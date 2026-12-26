import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteCommandRecord, RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { mergeHistoryWithLiveEvents, readRemoteHistory, resolvePreloadedAdoption } from '../src/state/agentHubHistory';
import {
  clearCachedRemoteSessionEvents,
  createRemotePreloader,
  getCachedRemoteSessionEvents,
  migrateCachedRemoteSessionEvents,
  setCachedRemoteSessionEvents,
  type CachedRemoteBindingSnapshot,
} from '../src/state/agentHubPreload';

const workspace = 'ws-preload-migration-01234567';
const runner: RemoteRunnerInfo = {
  id: 'desk',
  online: true,
  hostGeneration: 'gen-1',
  universalPreview: true,
  hasFullDiscovery: true,
  workspaces: [workspace],
  workspaceLabels: {},
  remoteFsSupported: true,
  candidates: [],
};

function makeSession(hub: string, patch: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: runner.id,
    hubSessionId: hub,
    providerSessionId: `native-${hub}`,
    agent: 'codex',
    online: true,
    controlConnected: false,
    hostGeneration: 'gen-1',
    workspacePath: workspace,
    executionState: 'idle',
    currentTurnId: null,
    lastActivityAtMs: 1_000,
    title: hub,
    ...patch,
  };
}

function makeSnapshot(hub: string, cursor: number, text: string): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: runner.id,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: hub,
        raw: { params: { items: [{ kind: 'message', role: 'assistant', id: `msg-${hub}-${cursor}`, text }] } },
      },
    },
  };
}

function makeDelta(hub: string, cursor: number, text: string): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: runner.id,
    payload: {
      type: 'event',
      event: {
        kind: 'item/completed',
        hub_session_id: hub,
        raw: { params: { turnId: `turn-${cursor}`, item: { type: 'agentMessage', id: `delta-${cursor}`, text } } },
      },
    },
  };
}

function makeDetail(session: RemoteSessionInfo, cursor: number, transcriptCursor: number | null, bindingPatch: Record<string, unknown> = {}) {
  return {
    provider: session.agent,
    cursor,
    replay_epoch: 'epoch-1',
    commands: [] as RemoteCommandRecord[],
    resume: { transcript: transcriptCursor, approvals: null },
    binding: {
      hub_session_id: session.hubSessionId,
      provider_session_id: session.providerSessionId,
      execution_state: session.executionState,
      control_connected: session.controlConnected,
      current_turn_id: session.currentTurnId,
      workspace_path: workspace,
      host_generation: session.hostGeneration,
      ...bindingPatch,
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearCachedRemoteSessionEvents();
});

describe('remote preload migration, warm refresh coalescing, and fenced binding adoption', () => {
  it('keeps a local preview through snapshot_required until a fresh snapshot is available', async () => {
    const target = { runnerId: runner.id, hubSessionId: 'local' };
    const source = () => ({ runners: [{ ...runner, localDirect: true }], sessions: [], alreadyPreviewed: new Set<string>() });
    const live = [makeSnapshot('local', 0, 'Visible')];
    setCachedRemoteSessionEvents(runner.id, 'local', live, 0, { direct: true });
    const cached = getCachedRemoteSessionEvents(runner.id, 'local')!;
    const signal = new AbortController().signal;
    const fresh = makeSnapshot('local', 120, 'Updated');
    let available = false;
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('/sessions/')) return Response.json({}, { status: 404 });
      if (url.includes('osmat_snapshot=1')) {
        return available ? Response.json({ local_direct: true, events: [fresh] }) : Response.json({}, { status: 404 });
      }
      return Response.json({ local_direct: true, snapshot_required: true, truncated: true, events: [], cursor: 120 });
    });
    vi.stubGlobal('fetch', fetch);

    expect(await readRemoteHistory(target, cached, signal, source)).toBeNull();
    available = true;
    const recovered = await readRemoteHistory(target, cached, signal, source);
    expect(recovered).toMatchObject({ direct: true, truncatedReset: false, cursorMeta: { cursor: 0 } });
    expect(mergeHistoryWithLiveEvents(recovered!, cached, live)).toEqual([{ ...fresh, cursor: 0 }]);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it('zeroes migrated event cursors, clears carried binding snapshots, and lets authoritative target history supersede migrated preview without breaking fast-path skips', async () => {
    const srcEvent = makeSnapshot('hub-src', 950, 'preview from source');
    const srcForeign = makeDelta('hub-other', 951, 'unrelated frame');
    const sourceBinding: CachedRemoteBindingSnapshot = {
      runnerId: runner.id,
      provider: 'codex',
      requestedAt: 5_000,
      binding: {
        hub_session_id: 'hub-src',
        provider_session_id: 'native-hub-dst',
        execution_state: 'running',
        control_connected: true,
        current_turn_id: 'stale-turn',
        workspace_path: workspace,
        host_generation: 'gen-1',
      },
    };
    setCachedRemoteSessionEvents(runner.id, 'hub-src', [srcEvent, srcForeign], 951, {
      bindingSnapshot: sourceBinding,
      cursorMeta: { cursor: 951, lastPolledGlobalCursor: 960, replayEpoch: 'epoch-old' },
    });

    expect(migrateCachedRemoteSessionEvents(runner.id, 'hub-src', 'hub-dst')).toBe(true);

    const migrated = getCachedRemoteSessionEvents(runner.id, 'hub-dst')!;
    expect(migrated.cursor).toBe(0);
    expect(migrated.cursorMeta).toEqual({ cursor: 0, lastPolledGlobalCursor: -1, replayEpoch: undefined });
    expect(migrated.bindingSnapshot).toBeUndefined();
    expect(migrated.events.map(ev => ev.cursor)).toEqual([0, 0]);
    expect((migrated.events[0]!.payload.event as { hub_session_id?: string }).hub_session_id).toBe('hub-dst');

    // Source cache remains untouched.
    const sourceEntry = getCachedRemoteSessionEvents(runner.id, 'hub-src')!;
    expect(sourceEntry.events.map(ev => ev.cursor)).toEqual([950, 951]);
    expect(sourceEntry.bindingSnapshot).toEqual(sourceBinding);

    // Authoritative target HTTP history with lower cursor (12) cleanly supersedes migrated events.
    const dstSession = makeSession('hub-dst');
    const targetSnapshot = makeSnapshot('hub-dst', 12, 'authoritative target transcript');
    let eventFetchCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/events')) {
        eventFetchCount += 1;
        return Response.json({ events: [targetSnapshot], cursor: 12, replay_epoch: 'epoch-1', truncated_reset: false });
      }
      return Response.json(makeDetail(dstSession, 12, 12));
    }));

    const source = () => ({ runners: [runner], sessions: [dstSession], alreadyPreviewed: new Set<string>() });
    const firstRead = await readRemoteHistory({ runnerId: runner.id, hubSessionId: 'hub-dst' }, migrated, new AbortController().signal, source);
    expect(firstRead).not.toBeNull();
    expect(eventFetchCount).toBe(1);

    const merged = mergeHistoryWithLiveEvents(firstRead!, migrated, migrated.events);
    expect(merged).toEqual([targetSnapshot]);

    setCachedRemoteSessionEvents(runner.id, 'hub-dst', merged!, firstRead!.cursorMeta.cursor, {
      commands: firstRead!.commands,
      cursorMeta: firstRead!.cursorMeta,
      direct: firstRead!.direct,
    });

    // Subsequent poll with unchanged global cursor hits the fast-path skip without fetching /events again.
    const cachedAfter = getCachedRemoteSessionEvents(runner.id, 'hub-dst')!;
    const secondRead = await readRemoteHistory({ runnerId: runner.id, hubSessionId: 'hub-dst' }, cachedAfter, new AbortController().signal, source);
    expect(secondRead).not.toBeNull();
    expect(eventFetchCount).toBe(1);
    expect(secondRead!.events).toBe(cachedAfter.events);
  });

  it('coalesces non-gap fingerprint changes during an in-flight warm() preload instead of dropping the refresh', async () => {
    const s1 = makeSession('hub-warm', { lastActivityAtMs: 1_000, executionState: 'idle', currentTurnId: null });
    const s2 = makeSession('hub-warm', { lastActivityAtMs: 2_000, executionState: 'running', currentTurnId: 'turn-2' });
    let sessions: RemoteSessionInfo[] = [s1];
    let releaseFirstDetail!: () => void;
    const firstDetailGate = new Promise<void>(resolve => { releaseFirstDetail = resolve; });
    let detailCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/events')) {
        const cursor = detailCalls * 10;
        return Response.json({ events: [makeSnapshot('hub-warm', cursor, `reply-v${detailCalls}`)], cursor, replay_epoch: 'epoch-1' });
      }
      detailCalls += 1;
      if (detailCalls === 1) await firstDetailGate;
      const active = detailCalls === 1 ? s1 : s2;
      return Response.json(makeDetail(active, detailCalls * 10, detailCalls * 10));
    }));

    const preloader = createRemotePreloader(() => ({ runners: [runner], sessions, alreadyPreviewed: new Set<string>() }));
    preloader.warm({ runnerId: runner.id, hubSessionId: 'hub-warm' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(detailCalls).toBe(1);

    // Fingerprint changes while warm() is still in flight; update() calls load(target) with reconcileGap=false.
    sessions = [s2];
    preloader.update(sessions, null);

    releaseFirstDetail();
    for (let i = 0; i < 20 && detailCalls < 2; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(detailCalls).toBe(2);

    const cached = getCachedRemoteSessionEvents(runner.id, 'hub-warm');
    expect(cached?.cursor).toBe(20);
    expect(cached?.bindingSnapshot?.binding.execution_state).toBe('running');
    expect(cached?.bindingSnapshot?.binding.current_turn_id).toBe('turn-2');
    preloader.clear();
  });

  it('captures detailRequestedAt before readRemoteHistory in fetchAndCommit and adopts fenced binding updates via resolvePreloadedAdoption', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    const initialSession = makeSession('hub-adopt', {
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
      bindingStateAtMs: 9_000,
    });

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      // Simulate network latency advancing client clock during detail fetch.
      vi.advanceTimersByTime(500);
      if (url.includes('/events')) {
        return Response.json({ events: [makeSnapshot('hub-adopt', 30, 'preloaded reply')], cursor: 30, replay_epoch: 'epoch-1' });
      }
      return Response.json(makeDetail(initialSession, 30, 30, {
        execution_state: 'running',
        control_connected: true,
        current_turn_id: 'turn-live',
      }));
    }));

    const preloader = createRemotePreloader(() => ({ runners: [runner], sessions: [initialSession], alreadyPreviewed: new Set<string>() }));
    preloader.warm({ runnerId: runner.id, hubSessionId: 'hub-adopt' });
    const committed = await preloader.waitInFlight({ runnerId: runner.id, hubSessionId: 'hub-adopt' });
    expect(committed).toBe(true);

    const cached = getCachedRemoteSessionEvents(runner.id, 'hub-adopt')!;
    // detailRequestedAt must reflect the timestamp before readRemoteHistory started (10_000), not after network latency (11_000).
    expect(cached.bindingSnapshot).toMatchObject({
      runnerId: runner.id,
      provider: 'codex',
      requestedAt: 10_000,
      binding: {
        hub_session_id: 'hub-adopt',
        execution_state: 'running',
        control_connected: true,
        current_turn_id: 'turn-live',
      },
    });

    // Fresh binding adoption (bindingStateAtMs 9_000 <= requestedAt 10_000) returns bindingUpdate + requestedAt.
    const adopted = resolvePreloadedAdoption({ cachedHit: cached, currentSession: initialSession, now: 11_200 });
    expect(adopted).not.toBeNull();
    expect(adopted!.bindingUpdate).toEqual({
      runnerId: runner.id,
      provider: 'codex',
      binding: cached.bindingSnapshot!.binding,
      cursor: 30,
    });
    expect(adopted!.requestedAt).toBe(10_000);

    const updatedSessions = applyBindingUpdatesToSessions([initialSession], [adopted!.bindingUpdate!], [runner], adopted!.requestedAt);
    expect(updatedSessions[0]).toMatchObject({
      executionState: 'running',
      controlConnected: true,
      currentTurnId: 'turn-live',
      bindingStateAtMs: 10_000,
    });

    // Stale binding rejection: if currentSession already observed a newer binding state (10_500 > 10_000),
    // resolvePreloadedAdoption still adopts fresh events/commands but omits bindingUpdate.
    const newerSession: RemoteSessionInfo = {
      ...initialSession,
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
      bindingStateAtMs: 10_500,
    };
    const fenced = resolvePreloadedAdoption({ cachedHit: cached, currentSession: newerSession, now: 11_200 });
    expect(fenced).not.toBeNull();
    expect(fenced!.events).toBe(cached.events);
    expect(fenced!.bindingUpdate).toBeNull();
    expect(fenced!.requestedAt).toBeUndefined();

    // Cache validation guards: expired TTL, direct local entry, unreceipted commands, or missing providerSessionId reject adoption.
    expect(resolvePreloadedAdoption({ cachedHit: cached, currentSession: initialSession, now: cached.fetchedAt + 2_500 })).toBeNull();
    expect(resolvePreloadedAdoption({ cachedHit: { ...cached, direct: true }, currentSession: initialSession, now: 11_200 })).toBeNull();
    expect(resolvePreloadedAdoption({
      cachedHit: {
        ...cached,
        commands: [{ command: { client_cmd_id: 'c1', hub_session_id: 'hub-adopt', host_generation: 'gen-1', command: { action: 'send_prompt' } } }],
      },
      currentSession: initialSession,
      now: 11_200,
    })).toBeNull();
    expect(resolvePreloadedAdoption({ cachedHit: cached, currentSession: { ...initialSession, providerSessionId: undefined }, now: 11_200 })).toBeNull();

    preloader.clear();
  });
});
