import { describe, expect, it } from 'vitest';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import {
  clearCachedRemoteSessionEvents,
  flushTaggedRemoteFrames,
  peekRemoteSession,
  remoteSessionCacheKey,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';

describe('Remote frame batch flush', () => {
  it('persists queued frames for switched-away sessions into cache while preserving HTTP cursor metadata', () => {
    clearCachedRemoteSessionEvents();
    const targetA = { runnerId: 'pc', hubSessionId: 'hub-a' };
    const targetB = { runnerId: 'pc', hubSessionId: 'hub-b' };
    const snap = (hub: string, cursor: number) => ({
      cursor, runner_id: 'pc',
      payload: { type: 'event', event: { kind: 'history/snapshot', hub_session_id: hub, raw: { params: { items: [
        { kind: 'message', role: 'assistant', id: `base-${hub}`, text: `base-${hub}` },
      ] } } } },
    });
    const completed = (hub: string, cursor: number, text: string) => ({
      cursor, runner_id: 'pc',
      payload: { type: 'event', event: { kind: 'item/completed', hub_session_id: hub, raw: { params: {
        turnId: 'turn-1', item: { type: 'agentMessage', id: `msg-${cursor}`, text },
      } } } },
    });
    const snapA = snap('hub-a', 10);
    const snapB = snap('hub-b', 10);
    setCachedRemoteSessionEvents(targetA.runnerId, targetA.hubSessionId, [snapA], 10, {
      cursorMeta: { cursor: 10, lastPolledGlobalCursor: 500, replayEpoch: 'ep' },
    });
    setCachedRemoteSessionEvents(targetB.runnerId, targetB.hubSessionId, [snapB], 10, {
      cursorMeta: { cursor: 10, lastPolledGlobalCursor: 500, replayEpoch: 'ep' },
    });
    const nextB = flushTaggedRemoteFrames([
      { ...targetA, targetKey: remoteSessionCacheKey(targetA.runnerId, targetA.hubSessionId), frame: completed('hub-a', 20, 'Tail A') },
      { ...targetB, targetKey: remoteSessionCacheKey(targetB.runnerId, targetB.hubSessionId), frame: completed('hub-b', 21, 'Delta B') },
    ], targetB, [snapB], 21);
    expect(nextB?.map(e => e.cursor)).toEqual([10, 21]);
    const cachedA = peekRemoteSession(targetA)!;
    expect(cachedA.events.map(e => e.cursor)).toEqual([10, 20]);
    expect(cachedA.cursorMeta).toMatchObject({ cursor: 10, lastPolledGlobalCursor: 500 });
    expect(foldRemoteEvents(cachedA.events, 'hub-a').items.filter(m => m.text === 'Tail A')).toHaveLength(1);
    expect(peekRemoteSession(targetB)?.cursorMeta.cursor).toBe(10);
    // Clearing activeTarget before flush still persists queued frames without duplicates.
    expect(flushTaggedRemoteFrames([
      { ...targetA, targetKey: remoteSessionCacheKey(targetA.runnerId, targetA.hubSessionId), frame: completed('hub-a', 20, 'Tail A') },
    ], null, [], 22)).toBeNull();
    expect(foldRemoteEvents(peekRemoteSession(targetA)!.events, 'hub-a').items.filter(m => m.text === 'Tail A')).toHaveLength(1);
    clearCachedRemoteSessionEvents();
  });
});
