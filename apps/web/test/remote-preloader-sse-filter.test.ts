import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  clearCachedRemoteSessionEvents,
  createRemotePreloader,
  peekRemoteSession,
} from '../src/state/agentHubPreload';

const workspace = 'ws-test-sse-filter';
const runner: RemoteRunnerInfo = {
  id: 'desk', online: true, hostGeneration: 'gen', universalPreview: true, hasFullDiscovery: true,
  workspaces: [workspace], workspaceLabels: {}, remoteFsSupported: true, candidates: [],
};

function makeSession(hub: string, activity: number, runnerId = runner.id): RemoteSessionInfo {
  return {
    runnerId, hubSessionId: hub, providerSessionId: `native-${hub}`, agent: 'codex',
    online: true, controlConnected: true, hostGeneration: 'gen', workspacePath: workspace,
    executionState: 'running', currentTurnId: 'turn-1', lastActivityAtMs: activity, title: hub,
  };
}

function makeDetail(item: RemoteSessionInfo, cursor = 10) {
  return {
    provider: item.agent, cursor, replay_epoch: 'epoch', commands: [],
    resume: { transcript: cursor, approvals: null },
    binding: {
      hub_session_id: item.hubSessionId, provider_session_id: item.providerSessionId,
      execution_state: item.executionState, control_connected: item.controlConnected,
      current_turn_id: item.currentTurnId, workspace_path: workspace, host_generation: 'gen',
    },
  };
}

function makeSnapshot(hub: string, cursor = 10, runnerId = runner.id) {
  return {
    cursor, runner_id: runnerId,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot', hub_session_id: hub,
        raw: { params: { items: [{ kind: 'message', role: 'assistant', id: `reply-${hub}`, text: hub }] } },
      },
    },
  };
}

function makeEventFrame(hub: string, cursor: number, runnerId = runner.id) {
  return {
    event: 'remote', id: String(cursor),
    data: JSON.stringify({
      runner_id: runnerId, cursor,
      payload: {
        type: 'event',
        event: {
          kind: 'item/agentMessage/delta', hub_session_id: hub,
          raw: { params: { itemId: `reply-${hub}`, delta: `-${cursor}` } },
        },
      },
    }),
  };
}

function makeReceiptFrame(hub: string, cursor: number, runnerId = runner.id) {
  return {
    event: 'remote', id: String(cursor),
    data: JSON.stringify({
      runner_id: runnerId, cursor,
      payload: { type: 'receipt', receipt: { hub_session_id: hub, command_id: `cmd-${cursor}`, status: 'accepted' } },
    }),
  };
}

async function setupPreloader() {
  vi.useFakeTimers();
  const active = makeSession('active', 100);
  const bg1 = makeSession('bg-1', 90);
  const bg2 = makeSession('bg-2', 80);
  const bg3 = makeSession('bg-3', 70);
  const sessions = [active, bg1, bg2, bg3];
  const reconcileHubs: string[] = [];
  const fetchMock = vi.fn(async (path: string) => {
    const url = new URL(path, 'https://test.invalid');
    const hub = url.searchParams.get('hub');
    if (!hub) {
      const target = sessions.find(s => path.endsWith('/' + s.hubSessionId))!;
      reconcileHubs.push(target.hubSessionId);
      return Response.json(makeDetail(target, 10));
    }
    return Response.json({ events: [makeSnapshot(hub, 10)], has_more: false });
  });
  vi.stubGlobal('fetch', fetchMock);
  const alreadyPreviewed = new Set<string>();
  const loader = createRemotePreloader(() => ({ runners: [runner], sessions, alreadyPreviewed }));
  loader.update(sessions, active);
  await vi.advanceTimersByTimeAsync(20);
  reconcileHubs.length = 0;
  return { loader, active, bg1, bg2, bg3, reconcileHubs };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearCachedRemoteSessionEvents();
});

describe('Remote preloader SSE envelope pre-filter', () => {
  it('skips parseDirectSseBatch for active-session and other-runner bursts', async () => {
    const { loader, bg1, bg2, bg3, reconcileHubs } = await setupPreloader();
    try {
      const parseSpy = vi.spyOn(JSON, 'parse');

      const activeBurst = [11, 12, 13, 14, 15].map(c => makeEventFrame('active', c));
      loader.accept(activeBurst);
      expect(parseSpy).toHaveBeenCalledTimes(activeBurst.length);

      parseSpy.mockClear();
      const otherRunnerBurst = [
        makeEventFrame('bg-1', 16, 'other-desk'),
        makeReceiptFrame('bg-2', 17, 'other-desk'),
      ];
      loader.accept(otherRunnerBurst);
      expect(parseSpy).toHaveBeenCalledTimes(otherRunnerBurst.length);

      await vi.advanceTimersByTimeAsync(200);
      expect(reconcileHubs).toEqual([]);
      expect(peekRemoteSession(bg1)?.events.map(e => e.cursor)).toEqual([10]);
      expect(peekRemoteSession(bg2)?.events.map(e => e.cursor)).toEqual([10]);
      expect(peekRemoteSession(bg3)?.events.map(e => e.cursor)).toEqual([10]);
    } finally {
      loader.clear();
    }
  });

  it('delivers matched background event/receipt and mixed bursts while skipping unmatched targets', async () => {
    const { loader, bg1, bg2, bg3, reconcileHubs } = await setupPreloader();
    try {
      const parseSpy = vi.spyOn(JSON, 'parse');

      loader.accept([makeEventFrame('bg-1', 11)]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(peekRemoteSession(bg1)?.events.map(e => e.cursor)).toEqual([10, 11]);
      expect(peekRemoteSession(bg2)?.events.map(e => e.cursor)).toEqual([10]);

      parseSpy.mockClear();
      loader.accept([makeReceiptFrame('bg-2', 12)]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(150);
      expect(reconcileHubs).toEqual(['bg-2']);

      reconcileHubs.length = 0;
      parseSpy.mockClear();
      loader.accept([makeEventFrame('active', 13), makeEventFrame('bg-1', 14)]);
      expect(parseSpy).toHaveBeenCalledTimes(4);
      expect(peekRemoteSession(bg1)?.events.map(e => e.cursor)).toEqual([10, 11, 14]);
      expect(peekRemoteSession(bg3)?.events.map(e => e.cursor)).toEqual([10]);
    } finally {
      loader.clear();
    }
  });

  it('falls back to mustPassAll on session-less control, missing runner_id, empty, and malformed frames', async () => {
    const { loader, reconcileHubs } = await setupPreloader();
    const fallbackFrames = [
      { event: 'remote', id: '21', data: JSON.stringify({ runner_id: 'desk', cursor: 21, payload: { type: 'ready' } }) },
      { event: 'remote', id: '22', data: JSON.stringify({ runner_id: 'desk', cursor: 22, payload: { type: 'host_lost' } }) },
      { event: 'remote', id: '23', data: JSON.stringify({ cursor: 23, payload: { type: 'event', event: { hub_session_id: 'bg-1' } } }) },
      { event: 'remote', id: '24', data: JSON.stringify({ runner_id: 'desk', cursor: 24, payload: { type: 'event', event: { kind: 'turn/completed' } } }) },
      { event: 'remote', id: '25', data: JSON.stringify({ runner_id: 'desk', cursor: 25, payload: { type: 'receipt', receipt: { status: 'accepted' } } }) },
      makeReceiptFrame('', 25),
      { event: 'remote', id: '26', data: '{malformed-json' },
      { event: 'remote', id: '27', data: '' },
    ];
    try {
      for (const f of fallbackFrames) {
        reconcileHubs.length = 0;
        loader.accept([f]);
        await vi.advanceTimersByTimeAsync(150);
        expect(reconcileHubs.sort()).toEqual(['bg-1', 'bg-2', 'bg-3']);
      }
    } finally {
      loader.clear();
    }
  });
});
