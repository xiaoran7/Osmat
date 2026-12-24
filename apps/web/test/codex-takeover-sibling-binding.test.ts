import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteCommandRecord, RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { takeOverIdleCodex } from '../src/lib/codexTakeover';
import { buildConnectingSessionPlaceholder } from '../src/state/agentHubDiff';
import {
  clearCachedRemoteSessionEvents,
  getCachedRemoteSessionEvents,
  migrateCachedRemoteSessionEvents,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

const id = '01234567-1234-4321-9123-123456789abc';
const session: RemoteSessionInfo = {
  runnerId: 'pc', hubSessionId: 'hub', hostGeneration: 'g', title: 'Review', agent: 'codex',
  workspacePath: 'ws-test-0123456789abcdef', providerSessionId: id, online: true,
  executionState: 'idle', controlConnected: false, currentTurnId: null,
};
const candidate = {
  provider: 'codex', providerSessionId: id, executionState: 'idle', desktopActive: false,
  workspacePath: session.workspacePath, title: session.title,
};
const runner: RemoteRunnerInfo = {
  id: 'pc', online: true, hostGeneration: 'g', candidates: [candidate],
  workspaces: [session.workspacePath], workspaceLabels: {}, remoteFsSupported: true,
};
const binding = {
  hub_session_id: 'hub', provider_session_id: id, workspace_path: session.workspacePath, host_generation: 'g',
  execution_state: 'idle', control_connected: true, current_turn_id: null,
};
const snapshot = (execution = 'unknown', active = false) => Response.json({
  runners: [{ runner_id: 'pc', online: true, hello: {
    host_generation: 'g', discovery: { candidates: [{
      provider_session_id: id, provider: 'codex', desktop_active: active, execution_state: 'idle',
    }] },
  } }],
  sessions: [{ runner_id: 'pc', provider: 'codex', online: true,
    binding: { ...binding, execution_state: execution, control_connected: false } }],
});

describe('Codex handoff sibling bindings', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    clearCachedRemoteSessionEvents();
  });

  it('enriches unknown preview siblings in takeOverIdleCodex while blocking busy, active, or stale siblings', async () => {
    const writes: string[] = [];
    const makeSnap = async (patch: Record<string, unknown>, desktopActive = false) => {
      const data = await snapshot('unknown', desktopActive).json();
      data.runners[0].local_direct = true;
      data.sessions.push({ ...data.sessions[0], binding: { ...binding, hub_session_id: 'hub-2', control_connected: false, ...patch } });
      return Response.json(data);
    };
    vi.stubGlobal('fetch', async (_url: string, options?: RequestInit) => {
      if (options?.method !== 'POST') return makeSnap({ execution_state: 'unknown' });
      const { client_cmd_id } = JSON.parse(String(options.body));
      writes.push(client_cmd_id);
      return Response.json({ receipt: { client_cmd_id, status: 'accepted', result: { binding } } });
    });
    const unknownSession = { ...session, executionState: 'unknown' };
    await expect(takeOverIdleCodex(unknownSession, new AbortController().signal, vi.fn(), true))
      .resolves.toMatchObject({ hubSessionId: 'hub', controlConnected: true, executionState: 'idle' });
    expect(writes).toHaveLength(1);
    for (const [bad, desktopActive] of [
      [{ execution_state: 'running' }, false],
      [{ execution_state: 'awaiting_permission' }, false],
      [{ execution_state: 'awaiting_input' }, false],
      [{ execution_state: 'releasing_control' }, false],
      [{ execution_state: 'idle', host_generation: 'g-old' }, false],
      [{ execution_state: 'unknown' }, true],
    ] as const) {
      vi.stubGlobal('fetch', vi.fn(() => makeSnap(bad, desktopActive)));
      await expect(takeOverIdleCodex(unknownSession, new AbortController().signal, vi.fn(), true)).rejects.toThrow('空闲');
    }
  });

  it('upserts confirmed sibling ownerId and migrates cached transcript events with rewritten hub_session_id for foldRemoteEvents', async () => {
    const snapEv: RemoteEventEnvelope = {
      cursor: 1,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'history/snapshot',
          hub_session_id: 'hub',
          binding: { ...binding, hub_session_id: 'hub', control_connected: false },
          raw: {
            params: {
              items: [
                { kind: 'message', role: 'user', id: 'user:turn-1', turn_id: 'turn-1', text: 'hi from preview' },
                { kind: 'message', role: 'assistant', id: 'asst-1', turn_id: 'turn-1', text: 'hello from codex' },
              ],
            },
          },
        },
      },
    };
    const deltaEv: RemoteEventEnvelope = {
      cursor: 2,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'item/completed',
          hub_session_id: 'hub',
          raw: { params: { turnId: 'turn-2', item: { type: 'agentMessage', id: 'asst-2', text: 'follow-up answer' } } },
        },
      },
    };
    const foreignEv: RemoteEventEnvelope = {
      cursor: 3,
      runner_id: 'pc',
      payload: {
        type: 'event',
        event: {
          kind: 'item/completed',
          hub_session_id: 'other-hub',
          raw: { params: { turnId: 'turn-9', item: { type: 'agentMessage', id: 'other-msg', text: 'foreign message' } } },
        },
      },
    };
    const cmd: RemoteCommandRecord = {
      command: {
        client_cmd_id: 'cmd-1',
        hub_session_id: 'hub',
        host_generation: 'g',
        command: { action: 'send_prompt', prompt: { text: 'hi from preview' } },
      },
      receipt: {
        client_cmd_id: 'cmd-1',
        status: 'accepted',
        result: { binding: { ...binding, hub_session_id: 'hub' } },
      },
    };
    setCachedRemoteSessionEvents('pc', 'hub', [snapEv, deltaEv, foreignEv], 3, { commands: [cmd] });
    const data = await snapshot().json();
    data.runners[0].local_direct = true;
    data.runners[0].hello.discovery.candidates[0].title = 'Review';
    data.sessions.unshift({ ...data.sessions[0], binding: { ...binding, hub_session_id: 'owner', execution_state: 'idle', control_connected: true } });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)));
    let liveSessions: RemoteSessionInfo[] = [session];
    const sessionsRef = { current: liveSessions };
    const localRunner = { ...runner, localDirect: true };
    const noop = vi.fn();
    let api!: ReturnType<typeof useAgentHubActions>;
    renderToStaticMarkup(createElement(() => {
      api = useAgentHubActions({
        runners: [localRunner], sessionsRef, navigationEpochRef: { current: 1 }, activeSession: session, activeRunner: localRunner,
        canonicalItems: [], optimisticPrompts: [], setOptimisticPrompts: noop, setActiveTarget: noop, setControlPhase: noop,
        setSessions: vi.fn((u) => { liveSessions = typeof u === 'function' ? u(liveSessions) : u; }),
        setGlobalApprovals: noop, setGlobalQuestions: noop, refreshSnapshot: async () => {}, refreshActiveHistory: async () => {},
        idempotencyRef: { current: createIdempotencyGuard() }, timersRef: { current: createTimerBag() }, onToastRef: { current: noop },
      });
      return null;
    }));
    await expect(api.changeSessionControl('acquire', new AbortController().signal, noop)).resolves.toBe('owner');
    const resolved = enrichSessionsWithRunners(liveSessions, [localRunner]).find(s => s.hubSessionId === 'owner')
      ?? buildConnectingSessionPlaceholder({ runnerId: 'pc', hubSessionId: 'owner' }, [localRunner]);
    expect(resolved).toMatchObject({ hubSessionId: 'owner', title: 'Review', controlConnected: true, providerSessionId: id, desktopActive: false });
    expect(sessionsRef.current.some(s => s.hubSessionId === 'owner' && s.controlConnected)).toBe(true);

    const migrated = getCachedRemoteSessionEvents('pc', 'owner');
    expect(migrated).toMatchObject({ fetchedAt: 0, cursorMeta: { cursor: 0, lastPolledGlobalCursor: -1 } });
    expect(migrated?.events).toHaveLength(3);
    expect((migrated?.events[0]?.payload.event as { hub_session_id?: string; binding?: { hub_session_id?: string } })).toMatchObject({
      hub_session_id: 'owner',
      binding: { hub_session_id: 'owner' },
    });
    expect((migrated?.events[1]?.payload.event as { hub_session_id?: string })).toMatchObject({ hub_session_id: 'owner' });
    expect((migrated?.events[2]?.payload.event as { hub_session_id?: string })).toMatchObject({ hub_session_id: 'other-hub' });
    expect(migrated?.commands[0]?.command.hub_session_id).toBe('owner');
    expect(migrated?.commands[0]?.receipt?.result?.binding?.hub_session_id).toBe('owner');

    // Verify foldRemoteEvents retains all migrated history for 'owner' and filters out unrelated hub_session_id frames.
    const folded = foldRemoteEvents(migrated!.events, 'owner', migrated!.commands);
    expect(folded.items.map(item => ({ kind: item.kind, text: item.text }))).toEqual([
      { kind: 'user', text: 'hi from preview' },
      { kind: 'assistant', text: 'hello from codex' },
      { kind: 'assistant', text: 'follow-up answer' },
    ]);

    // Verify source cache entry was not mutated.
    const source = getCachedRemoteSessionEvents('pc', 'hub');
    expect((source?.events[0]?.payload.event as { hub_session_id?: string; binding?: { hub_session_id?: string } })).toMatchObject({
      hub_session_id: 'hub',
      binding: { hub_session_id: 'hub' },
    });
    expect(source?.commands[0]?.command.hub_session_id).toBe('hub');
    expect(migrateCachedRemoteSessionEvents('pc', 'hub', 'owner')).toBe(false);
  });
});
