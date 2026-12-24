import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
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

  it('upserts confirmed sibling ownerId and migrates cached transcript events without placeholder flash', async () => {
    const ev = { seq: 1, runner_id: 'pc', hub_session_id: 'hub', ts: '2026-12-23T00:00:00Z', payload: { event: { type: 'user_message', text: 'hi' } } };
    setCachedRemoteSessionEvents('pc', 'hub', [ev], 1);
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
    expect(getCachedRemoteSessionEvents('pc', 'owner')).toMatchObject({ events: [ev], fetchedAt: 0, cursorMeta: { lastPolledGlobalCursor: -1 } });
    expect(migrateCachedRemoteSessionEvents('pc', 'hub', 'owner')).toBe(false);
  });
});
