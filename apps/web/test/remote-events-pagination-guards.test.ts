/**
 * Regression tests for `fetchRemoteEvents` pagination guards:
 * - Preserving `local_direct` zero-cursor `history/snapshot` events without advancing `httpCursor`
 * - Capping `truncated: true` stall-check bypass to one retry per call
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchRemoteEvents,
  foldRemoteEvents,
  type RemoteEventEnvelope,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import {
  mergeHistoryWithLiveEvents,
  readRemoteHistory,
  reconcileHistoryRefresh,
  type HistorySource,
} from '../src/state/agentHubHistory';
import { shouldRejectRegressiveBackgroundSnapshot } from '../src/state/agentHubSnapshotGuard';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('fetchRemoteEvents pagination guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves local_direct zero-cursor history/snapshot without advancing httpCursor', async () => {
    const snapshotEvent = {
      cursor: 0,
      runner_id: 'local-runner',
      payload: {
        type: 'event',
        event: {
          kind: 'history/snapshot',
          hub_session_id: 'hub-active-turn',
          raw: {
            params: {
              items: [
                { id: 'u1', role: 'user', text: 'check status' },
                { id: 'a1', role: 'assistant', text: 'running...' },
              ],
            },
          },
        },
      },
    };
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        local_direct: true,
        events: [snapshotEvent],
        cursor: 0,
        server_cursor: 0,
        has_more: false,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('local-runner', 'hub-active-turn', 0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.data?.cursor).toBe(0);
    expect(res.data?.serverCursor).toBe(0);
    expect(res.data?.truncatedReset).toBe(false);
    expect(res.data?.localSnapshotRequired).toBe(false);
    expect(res.data?.events).toHaveLength(1);
    expect(res.data?.events[0]?.cursor).toBe(0);
    expect(res.data?.events[0]?.payload).toMatchObject({
      type: 'event',
      event: { kind: 'history/snapshot', hub_session_id: 'hub-active-turn' },
    });
  });

  it('allows a single truncated reset followed by a valid page and reports truncatedReset=true', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return jsonResponse({ events: [], truncated: true, has_more: true });
      }
      return jsonResponse({
        events: [
          {
            cursor: 12,
            runner_id: 'r1',
            payload: { type: 'event', event: { kind: 'turn/completed' } },
          },
        ],
        cursor: 12,
        truncated: false,
        has_more: false,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('r1', 'hub-trunc-ok', 50);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.ok).toBe(true);
    expect(res.data?.truncatedReset).toBe(true);
    expect(res.data?.cursor).toBe(12);
    expect(res.data?.serverCursor).toBe(12);
    expect(res.data?.events.map((e) => e.cursor)).toEqual([12]);
  });

  it('fails fast on call 2 with history_cursor_stalled on repeated truncated + has_more without cursor progress', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ events: [], truncated: true, has_more: true }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('r1', 'hub-trunc-loop', 50);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.ok).toBe(false);
    expect(res.status).toBe(502);
    expect(res.data).toBeNull();
    expect(res.errorCode).toBe('REMOTE_EVENTS_FAILED');
    expect(res.errorMessage).toContain('history_cursor_stalled');
  });

  it('keeps localSnapshotRequired=true when local_direct requests a snapshot fallback', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        local_direct: true,
        snapshot_required: true,
        events: [],
        has_more: false,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('local-runner', 'hub-snap-req', 0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.data?.localSnapshotRequired).toBe(true);
    expect(res.data?.events).toEqual([]);
    expect(res.data?.cursor).toBe(0);
  });

  it('exits cleanly if a second truncated page has has_more=false and fewer than 1000 events', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return jsonResponse({ events: [], truncated: true, has_more: true });
      }
      return jsonResponse({ events: [], truncated: true, has_more: false });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('r1', 'hub-trunc-end', 50);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.ok).toBe(true);
    expect(res.data?.truncatedReset).toBe(true);
    expect(res.data?.cursor).toBe(0);
    expect(res.data?.events).toEqual([]);
  });

  it('advances cursor normally for local_direct snapshots with positive cursor', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        local_direct: true,
        events: [
          {
            cursor: 37,
            runner_id: 'local-runner',
            payload: {
              type: 'event',
              event: {
                kind: 'history/snapshot',
                hub_session_id: 'hub-idle',
                raw: { params: { items: [{ id: 'u1', role: 'user', text: 'done' }] } },
              },
            },
          },
        ],
        cursor: 37,
        has_more: false,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRemoteEvents('local-runner', 'hub-idle', 0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.data?.cursor).toBe(37);
    expect(res.data?.serverCursor).toBe(37);
    expect(res.data?.events.map((e) => e.cursor)).toEqual([37]);
  });
});

function makeHistorySource(opts?: { runnerId?: string; hubSessionId?: string; localDirect?: boolean }): HistorySource {
  const runnerId = opts?.runnerId ?? 'r1';
  const hubSessionId = opts?.hubSessionId ?? 'hub-target';
  const localDirect = opts?.localDirect ?? false;
  const runner: RemoteRunnerInfo = {
    id: runnerId,
    name: runnerId,
    online: true,
    localDirect,
    workspaces: [],
    candidates: [],
  };
  const session: RemoteSessionInfo = {
    runnerId,
    hubSessionId,
    agent: 'codex',
    title: 'Target session',
    controlConnected: true,
    executionState: 'idle',
  };
  return () => ({
    runners: [runner],
    sessions: [session],
    streamConnected: false,
    alreadyPreviewed: new Set<string>(),
  });
}

function makeMessageEvent(runnerId: string, hubSessionId: string, cursor: number, text: string) {
  return {
    cursor,
    runner_id: runnerId,
    payload: {
      type: 'event',
      event: {
        kind: 'item/completed',
        hub_session_id: hubSessionId,
        raw: {
          params: {
            turnId: `turn-${cursor}`,
            item: { type: 'agentMessage', id: `msg-${cursor}`, text },
          },
        },
      },
    },
  };
}

describe('readRemoteHistory serverCursor advancement and lastPolledGlobalCursor capping', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('advances cursorMeta.cursor to serverCursor (2048), caps lastPolledGlobalCursor below detail.cursor (2310), and recovers 2310 on the next poll', async () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-gap' };
    const source = makeHistorySource(target);
    const seenAfter: Array<string | null> = [];
    const targetEvent = makeMessageEvent(target.runnerId, target.hubSessionId, 2310, 'Recovered after 2048 gap');

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.includes('/sessions/')) {
        return jsonResponse({
          hub_session_id: target.hubSessionId,
          cursor: 2310,
          replay_epoch: 'epoch-1',
          commands: [],
        });
      }
      const after = url.searchParams.get('after');
      seenAfter.push(after);
      if (after === null) {
        return jsonResponse({
          ok: true,
          events: [],
          cursor: 2048,
          server_cursor: 2048,
          has_more: false,
        });
      }
      expect(after).toBe('2048');
      return jsonResponse({
        ok: true,
        events: [targetEvent],
        cursor: 2310,
        server_cursor: 2310,
        has_more: false,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const signal = new AbortController().signal;
    const first = (await readRemoteHistory(target, null, signal, source))!;
    expect(first).not.toBeNull();
    expect(first.direct).toBe(false);
    expect(first.events).toEqual([]);
    expect(first.cursorMeta).toEqual({
      cursor: 2048,
      lastPolledGlobalCursor: 2048,
      replayEpoch: 'epoch-1',
    });

    const cachedAfterFirst: CachedRemoteSessionEntry = {
      events: first.events,
      cursor: first.cursorMeta.cursor,
      commands: first.commands,
      fetchedAt: Date.now(),
      direct: first.direct,
      cursorMeta: first.cursorMeta,
    };
    const second = (await readRemoteHistory(target, cachedAfterFirst, signal, source))!;
    expect(second).not.toBeNull();
    expect(seenAfter).toEqual([null, '2048']);
    expect(second.events.map((e) => e.cursor)).toEqual([2310]);
    expect(second.cursorMeta).toEqual({
      cursor: 2310,
      lastPolledGlobalCursor: 2310,
      replayEpoch: 'epoch-1',
    });
  });

  it('does not short-circuit warm cache when an empty bounded scan stops before detail.cursor', async () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-warm-gap' };
    const source = makeHistorySource(target);
    const baseEvent = makeMessageEvent(target.runnerId, target.hubSessionId, 100, 'Existing reply');
    const tailEvent = makeMessageEvent(target.runnerId, target.hubSessionId, 2310, 'New reply past gap');
    const seenAfter: Array<string | null> = [];

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.includes('/sessions/')) {
        return jsonResponse({
          hub_session_id: target.hubSessionId,
          cursor: 2310,
          replay_epoch: 'epoch-1',
          commands: [],
        });
      }
      const after = url.searchParams.get('after');
      seenAfter.push(after);
      if (after === '100') {
        return jsonResponse({
          ok: true,
          events: [],
          cursor: 2148,
          server_cursor: 2148,
          has_more: false,
        });
      }
      return jsonResponse({
        ok: true,
        events: [tailEvent],
        cursor: 2310,
        server_cursor: 2310,
        has_more: false,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const initialCache: CachedRemoteSessionEntry = {
      events: [baseEvent],
      cursor: 100,
      commands: [],
      fetchedAt: Date.now(),
      direct: false,
      cursorMeta: { cursor: 100, lastPolledGlobalCursor: 100, replayEpoch: 'epoch-1' },
    };
    const signal = new AbortController().signal;
    const first = (await readRemoteHistory(target, initialCache, signal, source))!;
    expect(first.cursorMeta).toEqual({
      cursor: 2148,
      lastPolledGlobalCursor: 2148,
      replayEpoch: 'epoch-1',
    });

    const cachedAfterFirst: CachedRemoteSessionEntry = {
      events: first.events,
      cursor: first.cursorMeta.cursor,
      commands: first.commands,
      fetchedAt: Date.now(),
      direct: first.direct,
      cursorMeta: first.cursorMeta,
    };
    const second = (await readRemoteHistory(target, cachedAfterFirst, signal, source))!;
    expect(seenAfter).toEqual(['100', '2148']);
    expect(second.events.map((e) => e.cursor)).toEqual([100, 2310]);
    expect(second.cursorMeta).toEqual({
      cursor: 2310,
      lastPolledGlobalCursor: 2310,
      replayEpoch: 'epoch-1',
    });
  });

  it('preserves the no-op short-circuit when serverCursor catches up to detail.cursor', async () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-caught-up' };
    const source = makeHistorySource(target);
    const baseEvent = makeMessageEvent(target.runnerId, target.hubSessionId, 100, 'Already loaded');
    let eventCalls = 0;

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.includes('/sessions/')) {
        return jsonResponse({
          hub_session_id: target.hubSessionId,
          cursor: 500,
          replay_epoch: 'epoch-1',
          commands: [],
        });
      }
      eventCalls += 1;
      return jsonResponse({
        ok: true,
        events: [],
        cursor: 500,
        server_cursor: 500,
        has_more: false,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const initialCache: CachedRemoteSessionEntry = {
      events: [baseEvent],
      cursor: 100,
      commands: [],
      fetchedAt: Date.now(),
      direct: false,
      cursorMeta: { cursor: 100, lastPolledGlobalCursor: 100, replayEpoch: 'epoch-1' },
    };
    const signal = new AbortController().signal;
    const first = (await readRemoteHistory(target, initialCache, signal, source))!;
    expect(eventCalls).toBe(1);
    expect(first.cursorMeta).toEqual({
      cursor: 500,
      lastPolledGlobalCursor: 500,
      replayEpoch: 'epoch-1',
    });

    const cachedAfterFirst: CachedRemoteSessionEntry = {
      events: first.events,
      cursor: first.cursorMeta.cursor,
      commands: first.commands,
      fetchedAt: Date.now(),
      direct: first.direct,
      cursorMeta: first.cursorMeta,
    };
    const second = (await readRemoteHistory(target, cachedAfterFirst, signal, source))!;
    expect(eventCalls).toBe(1);
    expect(second.cursorMeta).toEqual({
      cursor: 500,
      lastPolledGlobalCursor: 500,
      replayEpoch: 'epoch-1',
    });
  });

  it('preserves zero-cursor local-direct history/snapshot invariants', async () => {
    const target = { runnerId: 'local-runner', hubSessionId: 'hub-direct' };
    const source = makeHistorySource({ ...target, localDirect: true });
    const snapshotEvent = {
      cursor: 0,
      runner_id: target.runnerId,
      payload: {
        type: 'event',
        event: {
          kind: 'history/snapshot',
          hub_session_id: target.hubSessionId,
          raw: {
            params: {
              items: [{ id: 'u1', role: 'user', text: 'hello' }],
            },
          },
        },
      },
    };

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.includes('/sessions/')) {
        return jsonResponse({
          hub_session_id: target.hubSessionId,
          local_direct: true,
          cursor: 2310,
          replay_epoch: 'local-1',
          commands: [],
        });
      }
      return jsonResponse({
        ok: true,
        local_direct: true,
        events: [snapshotEvent],
        cursor: 2048,
        server_cursor: 2048,
        has_more: false,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = (await readRemoteHistory(target, null, new AbortController().signal, source))!;
    expect(res).not.toBeNull();
    expect(res.direct).toBe(true);
    expect(res.cursorMeta.cursor).toBe(0);
    expect(res.events).toHaveLength(1);
    expect(res.events[0]?.cursor).toBe(0);
  });

  it('recovers via readLocalSnapshot when incremental after > 0 local-direct catch-up hits truncated + snapshot_required', async () => {
    const target = { runnerId: 'local-runner', hubSessionId: 'hub-direct-gap' };
    const source = makeHistorySource({ ...target, localDirect: false });
    const baseEvent = makeMessageEvent(target.runnerId, target.hubSessionId, 100, 'Before 8-page gap');
    const recoveredSnapshot = {
      cursor: 0,
      runner_id: target.runnerId,
      payload: {
        type: 'event',
        event: {
          kind: 'history/snapshot',
          hub_session_id: target.hubSessionId,
          raw: {
            params: {
              items: [
                { id: 'u1', role: 'user', text: 'Before 8-page gap' },
                { id: 'a1', role: 'assistant', text: 'Recovered tail reply' },
              ],
            },
          },
        },
      },
    };
    const seenEventUrls: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.includes('/sessions/')) {
        return jsonResponse({
          hub_session_id: target.hubSessionId,
          provider: 'codex',
          binding: { provider_session_id: 'prov-1' },
          cursor: 2310,
          replay_epoch: 'epoch-1',
          commands: [],
        });
      }
      seenEventUrls.push(url.search);
      if (url.searchParams.get('osmat_snapshot') === '1') {
        return jsonResponse({
          ok: true,
          local_direct: true,
          events: [recoveredSnapshot],
          cursor: 0,
          server_cursor: 0,
          has_more: false,
        });
      }
      return jsonResponse({
        ok: true,
        local_direct: true,
        truncated: true,
        snapshot_required: true,
        events: [],
        cursor: 2148,
        server_cursor: 2148,
        has_more: false,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1) Direct fetchRemoteEvents check with after > 0
    const directRes = await fetchRemoteEvents(target.runnerId, target.hubSessionId, 100);
    expect(directRes.ok).toBe(true);
    expect(directRes.data?.localSnapshotRequired).toBe(true);
    expect(directRes.data?.events).toEqual([]);

    // 2) Full readRemoteHistory incremental catch-up triggers readLocalSnapshot (osmat_snapshot=1)
    seenEventUrls.length = 0;
    const warmCache: CachedRemoteSessionEntry = {
      events: [baseEvent],
      cursor: 100,
      commands: [],
      fetchedAt: Date.now(),
      direct: false,
      cursorMeta: { cursor: 100, lastPolledGlobalCursor: 100, replayEpoch: 'epoch-1' },
    };
    const res = (await readRemoteHistory(target, warmCache, new AbortController().signal, source))!;
    expect(res).not.toBeNull();
    expect(res.direct).toBe(true);
    expect(res.events).toHaveLength(1);
    expect(res.events[0]?.cursor).toBe(0);
    expect(seenEventUrls).toHaveLength(2);
    expect(seenEventUrls[0]).toContain('after=100');
    expect(seenEventUrls[1]).toContain('osmat_snapshot=1');
  });

  it('preserves live SSE tail on empty HTTP poll when serverCursor > liveCursor for snapshot-free and snapshot-backed sessions', async () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-sse-tail' };
    const source = makeHistorySource(target);
    const makeDelta = (cursor: number, turnId: string, itemId: string, delta: string): RemoteEventEnvelope => ({
      cursor,
      runner_id: target.runnerId,
      payload: {
        type: 'event',
        event: {
          kind: 'item/agentMessage/delta',
          hub_session_id: target.hubSessionId,
          raw: { params: { turnId, itemId, delta } },
        },
      },
    });
    const makeCompleted = (cursor: number, turnId: string, itemId: string, text: string): RemoteEventEnvelope => ({
      cursor,
      runner_id: target.runnerId,
      payload: {
        type: 'event',
        event: {
          kind: 'item/completed',
          hub_session_id: target.hubSessionId,
          raw: { params: { turnId, item: { type: 'agentMessage', id: itemId, text } } },
        },
      },
    });
    const makeTurnDone = (cursor: number, turnId: string): RemoteEventEnvelope => ({
      cursor,
      runner_id: target.runnerId,
      payload: {
        type: 'event',
        event: { kind: 'turn/completed', hub_session_id: target.hubSessionId, raw: { params: { turnId } } },
      },
    });
    const makeSnapshot = (cursor: number): RemoteEventEnvelope => ({
      cursor,
      runner_id: target.runnerId,
      payload: {
        type: 'event',
        event: {
          kind: 'history/snapshot',
          hub_session_id: target.hubSessionId,
          raw: {
            params: {
              items: [{ id: 'msg-100', turn_id: 'turn-1', role: 'assistant', text: 'Turn 1', phase: 'final_answer' }],
            },
          },
        },
      },
    });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.includes('/sessions/')) {
        return jsonResponse({ hub_session_id: target.hubSessionId, cursor: 110, replay_epoch: 'epoch-1', commands: [] });
      }
      return jsonResponse({ ok: true, events: [], cursor: 110, server_cursor: 110, has_more: false, truncated: false });
    }));

    const tail = [
      makeDelta(105, 'turn-2', 'msg-106', 'Live SSE '),
      makeCompleted(106, 'turn-2', 'msg-106', 'Live SSE answer'),
      makeTurnDone(107, 'turn-2'),
    ];
    const signal = new AbortController().signal;

    // 1) Snapshot-free incremental session: live tail 105..107 is preserved and not wiped
    const baseMsg = makeCompleted(100, 'turn-1', 'msg-100', 'Turn 1');
    const cacheNoSnap: CachedRemoteSessionEntry = {
      events: [baseMsg],
      cursor: 100,
      commands: [],
      fetchedAt: Date.now(),
      direct: false,
      cursorMeta: { cursor: 100, lastPolledGlobalCursor: 100, replayEpoch: 'epoch-1' },
    };
    const resNoSnap = (await readRemoteHistory(target, cacheNoSnap, signal, source))!;
    expect(resNoSnap.cursorMeta.cursor).toBe(110);
    const reconciledNoSnap = reconcileHistoryRefresh({
      result: resNoSnap,
      cachedHit: cacheNoSnap,
      liveEvents: [baseMsg, ...tail],
      isBackground: true,
      currentSession: undefined,
      detailRequestedAt: Date.now(),
      runnerId: target.runnerId,
    });
    expect(reconciledNoSnap.nextEvents?.map((e) => e.cursor)).toEqual([100, 105, 106, 107]);
    const foldedNoSnap = foldRemoteEvents(reconciledNoSnap.nextEvents!, target.hubSessionId);
    expect(foldedNoSnap.items.filter((i) => i.text === 'Live SSE answer')).toHaveLength(1);

    // 2) Snapshot-backed session: no false missingStreamContent rejection, live tail preserved
    const baseSnap = makeSnapshot(100);
    const cacheWithSnap: CachedRemoteSessionEntry = {
      ...cacheNoSnap,
      events: [baseSnap],
    };
    const resWithSnap = (await readRemoteHistory(target, cacheWithSnap, signal, source))!;
    const reconciledSnap = reconcileHistoryRefresh({
      result: resWithSnap,
      cachedHit: cacheWithSnap,
      liveEvents: [baseSnap, ...tail],
      isBackground: true,
      currentSession: undefined,
      detailRequestedAt: Date.now(),
      runnerId: target.runnerId,
    });
    expect(reconciledSnap.nextEvents?.map((e) => e.cursor)).toEqual([100, 105, 106, 107]);

    // 3) Cold empty history with non-empty live SSE events keeps all positive-cursor live events
    const resCold = (await readRemoteHistory(target, null, signal, source))!;
    expect(resCold.events).toEqual([]);
    expect(resCold.cursorMeta.cursor).toBe(110);
    const mergedCold = mergeHistoryWithLiveEvents(resCold, null, tail);
    expect(mergedCold?.map((e) => e.cursor)).toEqual([105, 106, 107]);

    // 4) Empty live still advances cursorMeta.cursor to serverCursor
    expect(mergeHistoryWithLiveEvents(resCold, null, [])).toEqual([]);
    expect(resCold.cursorMeta.cursor).toBe(110);

    // 5) truncatedReset === true with matching replayEpoch still filters by cursorMeta.cursor
    const truncatedRes = {
      ...resNoSnap,
      events: [baseMsg],
      truncatedReset: true,
      cursorMeta: { cursor: 110, lastPolledGlobalCursor: 110, replayEpoch: 'epoch-1' },
    };
    expect(mergeHistoryWithLiveEvents(truncatedRes, cacheNoSnap, [baseMsg, ...tail])?.map((e) => e.cursor)).toEqual([100]);
  });

  it('rejects snapshot-free background regressions that drop higher-cursor transcript events or message turns', () => {
    const msg100 = makeMessageEvent('r1', 'hub-guard', 100, 'Turn 1');
    const delta105: RemoteEventEnvelope = {
      cursor: 105,
      runner_id: 'r1',
      payload: {
        type: 'event',
        event: {
          kind: 'item/agentMessage/delta',
          hub_session_id: 'hub-guard',
          raw: { params: { turnId: 'turn-2', itemId: 'msg-106', delta: 'Streaming tail' } },
        },
      },
    };
    const msg106 = makeMessageEvent('r1', 'hub-guard', 106, 'Turn 2');
    const msgZeroTurn2 = makeMessageEvent('r1', 'hub-guard', 0, 'Zero-cursor turn 2');

    // Dropping higher-cursor streaming delta or completed turn is rejected
    expect(shouldRejectRegressiveBackgroundSnapshot([msg100, delta105], [msg100], false)).toBe(true);
    expect(shouldRejectRegressiveBackgroundSnapshot([msg100, delta105, msg106], [msg100], false)).toBe(true);
    // Dropping a completed message turn present in prev is rejected even when max cursor is unchanged
    expect(shouldRejectRegressiveBackgroundSnapshot([msg100, msgZeroTurn2], [msg100], false)).toBe(true);
    // Forward progression without snapshots is allowed
    expect(shouldRejectRegressiveBackgroundSnapshot([msg100], [msg100, delta105], false)).toBe(false);
    expect(shouldRejectRegressiveBackgroundSnapshot([msg100, delta105], [msg100, delta105, msg106], false)).toBe(false);
  });
});
