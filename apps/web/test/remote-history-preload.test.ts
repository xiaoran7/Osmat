import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners, isRemoteSessionRunning } from '../src/lib/agenthubSessionTree';
import {
  fetchRemoteEvents, fetchRemoteSessionsSnapshot, foldRemoteEvents, parseRunnerHelloData,
  retainMissingSessions, type RemoteRunnerInfo, type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import { mergeHelloRunners, shouldRejectRegressiveBackgroundSnapshot, stabilizeSessions } from '../src/state/agentHubDiff';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { mergeHistoryWithLiveEvents, mergeStreamFrames, readRemoteHistory } from '../src/state/agentHubHistory';
import { readSessionSnapshots } from '../src/state/agentHubSnapshot';
import { changedEndpoint } from '../src/state/useAgentHubEndpoint';
import { clearCachedRemoteSessionEvents, createRemotePreloader, peekRemoteSession } from '../src/state/agentHubPreload';

const workspace = 'ws-test-aaaaaaaaaaaaaaaa';
const runner: RemoteRunnerInfo = {
  id: 'desk', online: true, hostGeneration: 'gen', universalPreview: true, hasFullDiscovery: true,
  workspaces: [workspace], workspaceLabels: {}, remoteFsSupported: true, candidates: [],
};

function session(hub: string, activity = 1, running = false): RemoteSessionInfo {
  return {
    runnerId: runner.id, hubSessionId: hub, providerSessionId: `native-${hub}`, agent: 'codex',
    online: true, controlConnected: true, hostGeneration: 'gen', workspacePath: workspace,
    executionState: running ? 'running' : 'idle', currentTurnId: running ? 'turn' : null,
    lastActivityAtMs: activity, title: hub,
  };
}

function detail(item: RemoteSessionInfo, transcript: number | null) {
  return {
    provider: item.agent, cursor: 500, replay_epoch: 'epoch', commands: [],
    resume: { transcript, approvals: null },
    binding: {
      hub_session_id: item.hubSessionId, provider_session_id: item.providerSessionId,
      execution_state: item.executionState, control_connected: item.controlConnected,
      current_turn_id: item.currentTurnId, workspace_path: workspace, host_generation: 'gen',
    },
  };
}

function snapshot(hub: string, cursor: number) {
  return { cursor, runner_id: runner.id, payload: { type: 'event', event: {
    kind: 'history/snapshot', hub_session_id: hub,
    raw: { params: { items: [{ kind: 'message', role: 'assistant', id: `reply-${hub}`, text: hub }] } },
  } } };
}

function windowSnapshot(cursor: number, turn: string, output: string, finished = true) {
  const message = { kind: 'message', role: 'assistant', turn_id: turn };
  const progress = { ...message, text: 'Working', phase: 'commentary' };
  const tool = { kind: 'tool', role: 'assistant', text: output };
  const summary = { ...message, text: 'Earlier answer', phase: 'final_answer' };
  const items = finished
    ? [summary, progress, tool, { ...message, text: 'Answer', phase: 'final_answer' }]
    : [{ kind: 'message', role: 'user', text: 'Earlier' }, summary, progress, tool];
  const { runner_id, payload } = snapshot('live', cursor);
  return { cursor, runner_id, payload: { ...payload, event: { ...payload.event, raw: { params: { items } } } } };
}

function frame(hub: string, cursor: number, kind = 'item/agentMessage/delta') {
  return { event: 'remote', id: String(cursor), data: JSON.stringify({
    runner_id: runner.id, cursor, payload: { type: 'event', event: {
      kind, hub_session_id: hub, raw: { params: { itemId: `reply-${hub}`, delta: ' continued' } },
    } },
  }) };
}

function historySource(sessions: RemoteSessionInfo[]) {
  const alreadyPreviewed = new Set<string>();
  return () => ({ runners: [runner], sessions, alreadyPreviewed });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearCachedRemoteSessionEvents();
});

describe('Remote session history on slow connections', () => {
  it('retains a stream reply through delayed local reads and renders its history echo once, even on a cold read', () => {
    const base = windowSnapshot(0, 'one', 'output');
    const reply = { kind: 'message', role: 'assistant', text: 'Next', phase: 'commentary', turn_id: 'two' };
    const frame = { cursor: 40, runner_id: runner.id, payload: { type: 'event', event: {
      kind: 'item/completed', hub_session_id: 'live', raw: { params: {
        turnId: 'two', item: { type: 'agentMessage', id: 'wire', text: reply.text, phase: reply.phase },
      } },
    } } };
    const cached = { events: [base], direct: true, cursor: 0, commands: [], fetchedAt: 1,
      cursorMeta: { cursor: 0, lastPolledGlobalCursor: -1 } };
    const result = { ...cached, detail: null, truncatedReset: false };
    const live = mergeStreamFrames(cached, cached.events, [frame]);
    expect(mergeStreamFrames(cached, cached.events, [frame, windowSnapshot(45, 'one', 'trimmed')])).toEqual(live);
    expect(mergeHistoryWithLiveEvents(result, cached, live)).toBeNull();
    const updated = { ...cached, events: live };
    expect(mergeHistoryWithLiveEvents(result, updated, live)).toBeNull();
    expect(mergeStreamFrames(updated, live, [windowSnapshot(45, 'one', 'trimmed')])).toEqual(live);
    const fresh = structuredClone(base);
    fresh.payload.event.raw.params.items.push(reply);
    const synced = { ...result, events: [fresh] };
    const key = (events: typeof live) => {
      const { items } = foldRemoteEvents(events, 'live');
      expect(items.filter(item => item.text === reply.text)).toHaveLength(1);
      return buildTurnRenderBlocks(items).at(-1);
    };
    const streamed = key(live);
    expect(streamed).toMatchObject({ kind: 'message' });
    for (const events of [
      mergeHistoryWithLiveEvents(synced, updated, live),
      mergeHistoryWithLiveEvents(synced, null, [frame]),
      mergeHistoryWithLiveEvents(result, null, [frame]),
    ]) {
      expect(key(events!)).toMatchObject({ key: streamed && 'key' in streamed ? streamed.key : '' });
    }
    const cloud = { ...result, events: [{ ...base, cursor: 39 }], direct: false,
      cursorMeta: { cursor: 39, lastPolledGlobalCursor: 39 } };
    expect(mergeHistoryWithLiveEvents(cloud, updated, live)?.map(event => event.cursor)).toEqual([39, 40]);
    expect(mergeHistoryWithLiveEvents({ ...cloud, events: [windowSnapshot(41, 'one', 'trimmed')],
      cursorMeta: { cursor: 41, lastPolledGlobalCursor: 41 } }, updated, live)).toBeNull();
  });

  it('preserves legacy reply IDs when a tool or earlier turn leaves the history window', () => {
    const history = windowSnapshot(0, 'one', 'tool');
    const items = history.payload.event.raw.params.items;
    const older = windowSnapshot(0, 'zero', 'earlier').payload.event.raw.params.items;
    const fold = (entries: typeof items) => {
      const copy = structuredClone(history);
      copy.payload.event.raw.params.items = entries;
      return foldRemoteEvents([copy], 'live').items;
    };
    const first = fold([...older, ...items]);
    const last = fold(items.filter(item => item.kind !== 'tool'));
    expect(last.at(-1)?.id).toBe(first.at(-1)?.id);
    const repeated = fold([...items, ...items]);
    expect(new Set(repeated.map(item => item.id)).size).toBe(repeated.length);
    expect(foldRemoteEvents([snapshot('live', 1)], 'live').items[0]?.id).toContain('reply-live');
  });

  it('treats bootstrap as identifying the current Hub and invalidates a real account or Hub change', () => {
    const account = { hub: 'a', account: 'one' };
    expect(changedEndpoint({ hub: 'a' }, account)).toBe(false);
    expect(changedEndpoint(account, { ...account })).toBe(false);
    expect(changedEndpoint(account, { ...account, account: 'two' })).toBe(true);
    expect(changedEndpoint(account, { hub: 'b' })).toBe(true);
  });

  it('opens a cold same-device transcript in one local request and reconciles cached content separately', async () => {
    const item = { ...session('local'), gatewayHistory: true };
    const source = () => ({ ...historySource([item])(), runners: [{ ...runner, localDirect: true }], streamConnected: true });
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ local_direct: true, events: [snapshot('local', 900)] }))
      .mockResolvedValueOnce(Response.json(detail(item, 20)))
      .mockResolvedValueOnce(Response.json({ events: [snapshot('local', 20)] }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    const first = (await readRemoteHistory(item, null, signal, source))!;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toContain('osmat_snapshot=1');
    expect(first.events[0]?.cursor).toBe(0);
    const synced = await readRemoteHistory(item, { ...first, cursor: 0, fetchedAt: 1 }, signal, source);
    expect(fetch.mock.calls[1]![0]).toContain('osmat_gateway=1');
    expect(synced?.cursorMeta.cursor).toBe(20);
  });

  it('uses the gateway replay for shared sessions and keeps the local snapshot outside its cursor range', async () => {
    const item = { ...session('live', 1, true), gatewayHistory: true };
    const source = () => ({ ...historySource([item])(), runners: [{ ...runner, localDirect: true }], streamConnected: true });
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(detail(item, 20)))
      .mockResolvedValueOnce(Response.json({ error: 'down' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...detail(item, null), resume: undefined, cursor: 920, local_direct: true }))
      .mockResolvedValueOnce(Response.json({ events: [snapshot('live', 920)] }))
      .mockResolvedValueOnce(Response.json(detail(item, 20)))
      .mockResolvedValueOnce(Response.json({ events: [snapshot('live', 20)] }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    const cachedShared = { events: [snapshot('live', 19)], fetchedAt: 1, cursor: 19, commands: [],
      cursorMeta: { cursor: 19, lastPolledGlobalCursor: 19 } };
    const direct = (await readRemoteHistory(item, cachedShared, signal, source))!;
    expect(direct.direct).toBe(true);
    expect(fetch.mock.calls[0]![0]).toContain('osmat_gateway=1');
    expect(fetch.mock.calls[1]![0]).toContain('osmat_gateway=1');
    expect(fetch.mock.calls[3]![0]).not.toContain('osmat_gateway');
    const cached = { ...direct, fetchedAt: 1, cursor: direct.cursorMeta.cursor };
    const live = JSON.parse(frame('live', 21).data);
    expect(mergeStreamFrames(cached, direct.events, [live, live]).map(entry => entry.cursor)).toEqual([0, 21]);
    const shared = await readRemoteHistory(item, cached, signal, source);
    expect(fetch.mock.calls[5]![0]).toContain('after=19');
    expect(shared?.direct).toBe(false);
    expect(shared?.cursorMeta.cursor).toBe(20);
  });

  it('rejects a partially written snapshot on both local and gateway paths without rejecting a replacement conversation', () => {
    const first = snapshot('live', 1);
    const full = structuredClone(first);
    full.payload.event.raw.params.items.push({ kind: 'message', role: 'assistant', id: 'answer', text: 'more' });
    expect(shouldRejectRegressiveBackgroundSnapshot([full], [first], true)).toBe(true);
    expect(shouldRejectRegressiveBackgroundSnapshot([full], [first], false)).toBe(true);
    expect(shouldRejectRegressiveBackgroundSnapshot([full], [snapshot('replacement', 5)], true)).toBe(false);
    expect(shouldRejectRegressiveBackgroundSnapshot([full], [snapshot('replacement', 5)], false)).toBe(false);
  });

  it('preserves active streaming deltas across stale snapshots and accepts snapshots that confirm or advance past the turn', () => {
    const base = {
      cursor: 10, runner_id: runner.id, payload: { type: 'event', event: {
        kind: 'history/snapshot', hub_session_id: 'live', raw: { params: { items: [
          { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Question 1' },
          { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Answer 1' },
        ] } },
      } },
    };
    const delta = {
      cursor: 11, runner_id: runner.id, payload: { type: 'event', event: {
        kind: 'item/agentMessage/delta', hub_session_id: 'live', raw: { params: {
          turnId: 't2', itemId: 'a2', delta: 'Streaming part 1',
        } },
      } },
    };
    const cached = { events: [base], direct: false, cursor: 10, commands: [], fetchedAt: 1,
      cursorMeta: { cursor: 10, lastPolledGlobalCursor: 10 } };
    const live = mergeStreamFrames(cached, cached.events, [delta]);
    const staleSame = { ...base, cursor: 12 };
    const staleTrimmed = {
      ...base, cursor: 13, payload: { ...base.payload, event: { ...base.payload.event, raw: { params: { items: [
        { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Question 1' },
        { kind: 'tool', role: 'assistant', text: 'trimmed' },
        { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Answer 1' },
      ] } } } },
    };
    expect(mergeStreamFrames(cached, live, [staleSame])).toEqual(live);
    expect(mergeStreamFrames(cached, live, [staleTrimmed])).toEqual(live);
    expect(mergeHistoryWithLiveEvents(
      { detail: null, events: [staleSame], truncatedReset: false, direct: false, commands: [],
        cursorMeta: { cursor: 12, lastPolledGlobalCursor: 12 } },
      cached, live,
    )).toBeNull();
    const confirmed = {
      ...base, cursor: 14, payload: { ...base.payload, event: { ...base.payload.event, raw: { params: { items: [
        ...base.payload.event.raw.params.items,
        { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Streaming part 1 complete' },
      ] } } } },
    };
    expect(mergeStreamFrames(cached, live, [confirmed]).at(-1)).toEqual(confirmed);
    const advanced = {
      ...base, cursor: 16, payload: { ...base.payload, event: { ...base.payload.event, raw: { params: { items: [
        { kind: 'message', role: 'user', id: 'u3', turn_id: 't3', text: 'Next prompt' },
        { kind: 'message', role: 'assistant', id: 'a3', turn_id: 't3', text: 'Next reply' },
      ] } } } },
    };
    expect(mergeStreamFrames(cached, live, [advanced]).at(-1)).toEqual(advanced);
  });

  it('preserves cold-session live completed turns when a delayed snapshot omits them', () => {
    const liveCompleted = {
      cursor: 40, runner_id: runner.id, payload: { type: 'event', event: {
        kind: 'item/completed', hub_session_id: 'cold', raw: { params: {
          turnId: 't2', item: { type: 'agentMessage', id: 'a2', text: 'Cold live answer' },
        } },
      } },
    };
    const delayedOlder = {
      cursor: 45, runner_id: runner.id, payload: { type: 'event', event: {
        kind: 'history/snapshot', hub_session_id: 'cold', raw: { params: { items: [
          { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Earlier prompt' },
          { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Earlier answer' },
        ] } },
      } },
    };
    expect(mergeStreamFrames(null, [liveCompleted], [delayedOlder])).toEqual([liveCompleted]);
    expect(mergeHistoryWithLiveEvents(
      { detail: null, events: [delayedOlder], truncatedReset: false, direct: false, commands: [],
        cursorMeta: { cursor: 45, lastPolledGlobalCursor: 45 } },
      null, [liveCompleted],
    )).toBeNull();
    const confirming = {
      ...delayedOlder, cursor: 46, payload: { ...delayedOlder.payload, event: { ...delayedOlder.payload.event, raw: { params: { items: [
        ...delayedOlder.payload.event.raw.params.items,
        { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Cold live answer' },
      ] } } } },
    };
    expect(mergeHistoryWithLiveEvents(
      { detail: null, events: [confirming], truncatedReset: false, direct: false, commands: [],
        cursorMeta: { cursor: 46, lastPolledGlobalCursor: 46 } },
      null, [liveCompleted],
    )).toEqual([confirming]);
  });

  it('keeps a completed window through equal-size replays ending in an untagged tool and accepts the next turn', () => {
    const final = windowSnapshot(0, 'one', 'output');
    const late = windowSnapshot(20, 'one', 'trimmed', false);
    const next = windowSnapshot(23, 'two', 'next', false);
    const delta = JSON.parse(frame('live', 21).data);
    delta.payload.event.raw.params.turnId = 'one';
    const receipt = { cursor: 22, runner_id: runner.id, payload: { type: 'receipt' } };
    expect(shouldRejectRegressiveBackgroundSnapshot([final], [late])).toBe(true);
    expect(shouldRejectRegressiveBackgroundSnapshot([final], [next])).toBe(false);
    expect(mergeStreamFrames(null, [final], [late, delta, receipt])).toEqual([final, receipt]);
    expect(mergeStreamFrames(null, [final], [late, next]).at(-1)).toEqual(next);
    expect(mergeStreamFrames(null, [final], [windowSnapshot(24, 'one', 'trimmed')]).at(-1))
      .toEqual({ ...final, cursor: 24 });
  });

  it('reopens from the local log and takes the shared cursor without replacing tool output', async () => {
    const item = { ...session('live'), gatewayHistory: true };
    const source = () => ({ ...historySource([item])(), runners: [{ ...runner, localDirect: true }], streamConnected: true });
    const local = windowSnapshot(901, 'one', 'full output');
    const remote = windowSnapshot(20, 'one', 'trimmed');
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ local_direct: true, events: [local] }))
      .mockResolvedValueOnce(Response.json(detail(item, 20)))
      .mockResolvedValueOnce(Response.json({ events: [remote] }));
    vi.stubGlobal('fetch', fetch);
    const cached = { events: [windowSnapshot(19, 'one', 'old', false)], cursor: 19, commands: [], fetchedAt: 1,
      cursorMeta: { cursor: 19, lastPolledGlobalCursor: 19 } };
    const signal = new AbortController().signal;
    const opened = (await readRemoteHistory(item, cached, signal, source, undefined, true))!;
    expect(fetch.mock.calls[0]![0]).toContain('osmat_snapshot=1');
    expect(opened.direct).toBe(true);
    const synced = await readRemoteHistory(item, { ...opened, cursor: 0, fetchedAt: 2 }, signal, source);
    expect(synced?.cursorMeta.cursor).toBe(20);
    expect(synced?.events).toEqual([{ ...local, cursor: 20 }]);
  });

  it('keeps sidebar candidates on partial hello and honors an explicit empty discovery', () => {
    const candidate = { provider: 'codex', providerSessionId: 'test', workspacePath: workspace, title: 'Test' };
    const previous = [{ ...runner, candidates: [candidate] }];
    const partial = mergeHelloRunners(previous, new Map([[runner.id, { ...runner, hasFullDiscovery: false }]]));
    expect(partial[0]?.candidates).toEqual([candidate]);
    const page = parseRunnerHelloData({ host_generation: 'gen', discovery: {
      candidates: [{ provider_session_id: 'other', title: 'Other' }], has_more: true,
    } });
    const merged = mergeHelloRunners(previous, new Map([[runner.id, { ...runner, ...page }]]));
    expect(merged[0]?.hasFullDiscovery).toBe(false);
    expect(merged[0]?.candidates.map(item => item.providerSessionId)).toEqual(['test', 'other']);
    expect(mergeHelloRunners(partial, new Map([[runner.id, runner]]))[0]?.candidates).toEqual([]);
  });

  it('holds unclassified idle bindings out of the first page until their archive status is known', () => {
    const idle = { ...session('old'), lastActivityAtMs: undefined };
    const active = session('working', 1, true);
    const list = (station: RemoteRunnerInfo) => buildAgentHubSidebarModel({
      runners: [station], sessions: [idle, active], selectedRunnerId: 'all', selectedAgentId: 'all',
      searchQuery: '', pendingCountForSession: () => 0,
    }).items.map(item => item.hubSessionId);
    const pending = { ...runner, localDirect: true, discoveryPending: true, hasFullDiscovery: false };
    expect(list(pending)).toEqual(['working']);
    const catalog = { ...runner, candidates: [{ provider: 'codex', providerSessionId: idle.providerSessionId!,
      workspacePath: workspace, title: 'Archived', archived: true }] };
    expect(list(mergeHelloRunners([pending], new Map([[runner.id, catalog]]))[0]!)).toEqual(['working']);
    expect(list(mergeHelloRunners([pending], new Map([[runner.id, runner]]))[0]!)).toEqual(['working', 'old']);
  });

  it('deduplicates a local alias but keeps other gateway bindings on the same workstation offline', () => {
    const old = { ...session('old'), title: 'Saved title', hasExplicitTitle: true, gatewayHistory: true };
    const other = { ...session('other'), gatewayHistory: true };
    const station = { ...runner, localDirect: true };
    const local = { ...session('local'), providerSessionId: old.providerSessionId!.toUpperCase() };
    const retained = retainMissingSessions({ cursor: 0, runners: [station], sessions: [local] },
      { cursor: 7, runners: [runner], sessions: [old, other] }, 'unavailable');
    expect(retained.cursor).toBe(7);
    expect(enrichSessionsWithRunners(retained.sessions, retained.runners)).toMatchObject([
      { hubSessionId: 'local', online: true, title: 'Saved title' },
      { hubSessionId: 'other', online: false, controlConnected: false },
    ]);
    expect(local.title).toBe('local');
  });

  it('shows local rows while the gateway is pending, keeps cursor zero on timeout and recovers without aliases', async () => {
    const previous = { cursor: 0, runners: [runner], sessions: [session('remote')] };
    const local = { runner_id: 'local', local_direct: true, online: true };
    const entry = { runner_id: 'local', hub_session_id: 'now', provider_session_id: 'native-one' };
    const preview = { runners: [local], sessions: [entry], cursor: 123, gateway_pending: true };
    let reject!: (reason: Error) => void;
    const pending = new Promise<Response>((_, fail) => { reject = fail; });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json(preview))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(Response.json({ ...preview, gateway_pending: false, cursor: 77 })));
    let current = previous;
    const apply = vi.fn((snap: typeof previous) => { current = snap; });
    const signal = new AbortController().signal;
    const read = readSessionSnapshots(signal, true, () => current, apply);
    await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());
    expect(current.sessions.map(item => item.hubSessionId)).toEqual(['now', 'remote']);
    expect(current.sessions[1]?.online).toBe(true);
    expect(current.cursor).toBe(0);
    reject(new Error('timeout'));
    await read;
    expect(current.sessions.map(item => item.online)).toEqual([true, false]);
    expect(current.cursor).toBe(0);
    await readSessionSnapshots(signal, false, () => current, apply);
    expect(current.sessions.map(item => item.hubSessionId)).toEqual(['now']);
    expect(current.cursor).toBe(77);
  });

  it('retains other workstations offline until a successful full list replaces them', async () => {
    const previous = { cursor: 30, runners: [runner], sessions: [session('remote')] };
    const local = { cursor: 0, runners: [{ runner_id: 'local', local_direct: true, online: true }], sessions: [] };
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ ...local, gateway_unavailable: true }))
      .mockResolvedValueOnce(Response.json(local)));
    const partial = await fetchRemoteSessionsSnapshot(previous);
    expect(partial.cursor).toBe(30);
    expect(partial.sessions).toMatchObject([{ hubSessionId: 'remote', online: false, controlConnected: false }]);
    expect((await fetchRemoteSessionsSnapshot(partial)).sessions).toEqual([]);
  });

  it('restores a missing snapshot before paging through tool deltas, preserving control', async () => {
    vi.useFakeTimers();
    const item = { ...session('old'), executionState: 'running' };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(detail(item, null)))
      .mockResolvedValueOnce(Response.json({ receipt: { status: 'accepted' } }))
      .mockResolvedValueOnce(Response.json(detail(item, 450)))
      .mockResolvedValueOnce(Response.json({ events: [snapshot('old', 450)] }));
    vi.stubGlobal('fetch', fetch);
    const pending = readRemoteHistory(item, null, new AbortController().signal, historySource([item]));
    await vi.advanceTimersByTimeAsync(1000);
    const result = await pending;
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(JSON.parse(fetch.mock.calls[1]![1].body).command).toEqual({
      action: 'connect', mode: 'preview', sandbox: 'read-only', approval_policy: 'untrusted',
      provider_session_id: item.providerSessionId, workspace_path: workspace,
    });
    expect(fetch.mock.calls[3]![0]).toContain('after=449');
    expect(result?.cursorMeta.cursor).toBe(450);
    expect(result?.detail?.binding?.control_connected).toBe(true);
  });

  it('keeps a real turn live, shows the first page and finishes after 20 seconds without preview', async () => {
    vi.useFakeTimers();
    const item = session('live', 1, true);
    const pages = vi.fn();
    const fetch = vi.fn(async (path: string) => {
      if (path.includes('/sessions/')) return Response.json(detail(item, null));
      const first = !path.includes('after=');
      await new Promise(resolve => setTimeout(resolve, 12_000));
      return Response.json({ events: [snapshot('live', first ? 10 : 11)], has_more: first });
    });
    vi.stubGlobal('fetch', fetch);
    const pending = readRemoteHistory(item, null, new AbortController().signal, historySource([item]), pages);
    await vi.advanceTimersByTimeAsync(12_010);
    expect(pages).toHaveBeenCalledWith([snapshot('live', 10)], 10);
    await vi.advanceTimersByTimeAsync(12_010);
    expect((await pending)?.cursorMeta.cursor).toBe(11);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[1]![0]).toContain('limit=1000');
    expect(fetch.mock.calls[2]![0]).toContain('after=10');
  });

  it('ends a broken replay when a page promises more but never advances', async () => {
    const fetch = vi.fn(async () => Response.json({ has_more: true, events: [] }));
    vi.stubGlobal('fetch', fetch);
    expect((await fetchRemoteEvents('desk', 'old', 42)).ok).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('settles a stale running badge only with explicit idle discovery and no controlled turn', () => {
    const stale = { ...session('old'), executionState: 'running' };
    const candidate = { provider: 'codex', providerSessionId: stale.providerSessionId!, workspacePath: workspace,
      title: 'old', executionState: 'idle', desktopActive: false, lastActivityAtMs: 5 };
    const hydrated = (item: RemoteSessionInfo, discovery = candidate) =>
      enrichSessionsWithRunners([item], [{ ...runner, candidates: [discovery] }])[0]!;
    expect(hydrated(stale)).toMatchObject({ controlConnected: true, executionState: 'idle' });
    expect(hydrated({ ...stale, currentTurnId: 'real' }).executionState).toBe('running');
    expect(hydrated({ ...stale, bindingStateAtMs: 6 }).executionState).toBe('idle');
    expect(hydrated({ ...stale, lastActivityAtMs: 6 }).executionState).toBe('running');
    expect(hydrated(stale, { ...candidate, desktopActive: true }).executionState).toBe('running');
  });

  it('keeps a completed Codex turn settled across late thread updates and polls until a new turn starts', () => {
    const active = session('old', 1, true);
    const done = { ...active, currentTurnId: null, executionState: 'completed' };
    const late = { ...done, executionState: 'running' };
    const update = (item: RemoteSessionInfo) => ({ runnerId: item.runnerId, binding: detail(item, null).binding });
    const finished = applyBindingUpdatesToSessions([active], [update(done), update(late)], [runner], 10);
    expect(finished[0]?.executionState).toBe('completed');
    const polled = stabilizeSessions(finished, [{ ...late, bindingStateAtMs: 15, title: 'Updated' }]);
    expect(polled[0]).toMatchObject({ executionState: 'completed', title: 'Updated', bindingStateAtMs: 10 });
    const refreshed = applyBindingUpdatesToSessions(polled, [update(late)], [runner], 20);
    expect(isRemoteSessionRunning(refreshed[0])).toBe(false);
    const next = applyBindingUpdatesToSessions(refreshed, [update({ ...active, currentTurnId: 'new' })], [runner], 30);
    expect(isRemoteSessionRunning(next[0])).toBe(true);
    expect(stabilizeSessions(finished, [{ ...late, hostGeneration: 'new' }])[0]?.executionState).toBe('running');
    expect(stabilizeSessions(finished, [{ ...late, controlConnected: false }])[0]?.executionState).toBe('running');
  });
});

describe('Recent remote sessions', () => {
  it('warms three other online sessions, streams only working ones and reconciles compact snapshots', async () => {
    vi.useFakeTimers();
    const active = session('shown', 8, true);
    const live = session('live', 7, true);
    const idle = session('idle', 6);
    const third = session('third', 5);
    const older = session('older', 1);
    const sessions = [older, third, active, live, idle, { ...session('offline', 10), online: false }];
    const loader = createRemotePreloader(historySource(sessions));
    const requests: string[] = [];
    let cursor = 9;
    vi.stubGlobal('fetch', async (path: string) => {
      const url = new URL(path, 'https://test.invalid');
      const hub = url.searchParams.get('hub');
      if (!hub) return Response.json(detail(sessions.find(item => path.endsWith('/' + item.hubSessionId))!, cursor));
      requests.push(hub);
      const snap = snapshot(hub, cursor);
      if (hub === 'live' && cursor === 13) snap.payload.event.raw.params.items[0]!.text = 'live continued';
      return Response.json({ events: [snap] });
    });
    loader.update(sessions, active);
    await vi.advanceTimersByTimeAsync(5);
    expect(requests.sort()).toEqual(['idle', 'live', 'third']);
    expect(peekRemoteSession(idle)?.prepared?.transcript.items[0]?.text).toBe('idle');
    expect(peekRemoteSession(active)).toBeUndefined();
    loader.accept([frame('idle', 10), frame('live', 11), frame('live', 11), frame('older', 12)]);
    expect(peekRemoteSession(idle)?.events).toHaveLength(1);
    expect(peekRemoteSession(live)?.events.map(event => event.cursor)).toEqual([9, 11]);
    expect(peekRemoteSession(live)?.cursorMeta.cursor).toBe(9);
    cursor = 13;
    loader.accept([frame('live', cursor, 'history/snapshot_updated')]);
    await vi.advanceTimersByTimeAsync(150);
    expect(peekRemoteSession(live)?.cursorMeta.cursor).toBe(cursor);
    expect(requests.slice(3)).toEqual(['live']);
    loader.update(sessions, live);
    loader.accept([frame('live', 14)]);
    expect(peekRemoteSession(live)?.cursor).toBe(cursor);
    loader.clear();
    await vi.runAllTimersAsync();
    expect(peekRemoteSession(active)).toBeUndefined();
  });
});
