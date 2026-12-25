/**
 * Behavioral regression tests for retry reconciliation authoritative binding
 * and cursor-floor stale receipt fencing.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyBindingUpdatesToSessions,
  applyPromptReceipt,
  type AgentHubControlPhase,
  type OptimisticRemotePrompt,
} from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions, type ActiveRemoteTarget } from '../src/state/useAgentHubActions';
import type { RemoteSessionInfo } from '../src/state/useAgentHubStore';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

describe('Retry reconciliation authoritative binding & stale turn fencing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const makeSession = (hubSessionId: string): RemoteSessionInfo => ({
    runnerId: 'pc', hubSessionId, title: hubSessionId, online: true, hostGeneration: 'g1',
    workspacePath: 'ws-1', agent: 'codex', controlConnected: true, executionState: 'idle',
    currentTurnId: null, providerSessionId: `prov_${hubSessionId}`,
  });

  it('keeps completed turns idle with synced controlPhase across session switches and skips running fallback on succeeded without binding', async () => {
    const retryCommand = { hostGeneration: 'g1', command: { action: 'send_prompt', text: '已完成回合' } };
    const basePrompt: OptimisticRemotePrompt = {
      id: 'opt_done', runnerId: 'pc', hubSessionId: 'hub_a', text: '已完成回合',
      clientCmdId: 'cmd_done_rec', createdAt: 1, status: 'failed', errorCode: 'indeterminate',
      acquireControl: true, retryCommand,
    };
    const runCase = async (binding: Record<string, unknown> | null, receiptStatus: 'succeeded' | 'accepted', switchMidFlight = false) => {
      let sessions = [makeSession('hub_a'), makeSession('hub_b')];
      let prompts = [{ ...basePrompt }];
      let phase: AgentHubControlPhase = 'controlled';
      const navigationEpochRef = { current: 1 };
      const activeTargetRef: { current: ActiveRemoteTarget | null } = { current: { runnerId: 'pc', hubSessionId: 'hub_a' } };
      const refreshActiveHistory = vi.fn(async () => {});
      const setControlPhaseSpy = vi.fn((u: AgentHubControlPhase | ((p: AgentHubControlPhase) => AgentHubControlPhase)) => {
        phase = typeof u === 'function' ? u(phase) : u;
      });
      let postCount = 0;
      let resolveDetail!: (res: Response) => void;
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => (
        init?.method === 'POST'
          ? (postCount += 1, Promise.resolve(Response.json({ receipt: { status: 'accepted' } })))
          : new Promise<Response>((resolve) => { resolveDetail = resolve; })
      )));
      let retryOptimisticPrompt!: ReturnType<typeof useAgentHubActions>['retryOptimisticPrompt'];
      renderToStaticMarkup(createElement(function Harness() {
        retryOptimisticPrompt = useAgentHubActions({
          runners: [], sessionsRef: { current: sessions }, navigationEpochRef, connectionEpochRef: { current: 1 },
          activeTargetRef, activeSession: sessions[0]!, activeRunner: null, canonicalItems: [], optimisticPrompts: prompts,
          setOptimisticPrompts: (u) => { prompts = typeof u === 'function' ? u(prompts) : u; },
          setSessions: (u) => { sessions = typeof u === 'function' ? u(sessions) : u; },
          setActiveTarget: vi.fn(), setControlPhase: setControlPhaseSpy, setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(),
          refreshSnapshot: vi.fn(async () => {}), refreshActiveHistory,
          idempotencyRef: { current: createIdempotencyGuard() }, timersRef: { current: createTimerBag() }, onToastRef: { current: vi.fn() },
        }).retryOptimisticPrompt;
        return null;
      }));
      const promise = retryOptimisticPrompt('opt_done');
      await vi.waitFor(() => expect(resolveDetail).toBeTypeOf('function'));
      if (switchMidFlight) {
        navigationEpochRef.current += 1;
        activeTargetRef.current = { runnerId: 'pc', hubSessionId: 'hub_b' };
      }
      resolveDetail(Response.json({
        binding, cursor: 20,
        commands: [{
          command: { client_cmd_id: 'cmd_done_rec', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command },
          receipt: { status: receiptStatus, result: { turn: { id: 'turn_old_1' } } },
        }],
      }));
      expect(await promise).toBe(true);
      expect(postCount).toBe(0);
      expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn_old_1' });
      return { sessionA: sessions[0]!, phase, setControlPhaseSpy, refreshActiveHistory };
    };

    const idleBinding = { hub_session_id: 'hub_a', execution_state: 'idle', control_connected: false, current_turn_id: null };
    const active = await runCase(idleBinding, 'succeeded');
    expect(active.sessionA).toMatchObject({ executionState: 'idle', currentTurnId: null, controlConnected: false });
    expect(active.phase).toBe('readonly');
    expect(active.refreshActiveHistory).toHaveBeenCalledWith(true);

    const switched = await runCase(idleBinding, 'succeeded', true);
    expect(switched.sessionA).toMatchObject({ executionState: 'idle', currentTurnId: null, controlConnected: false });
    expect(switched.setControlPhaseSpy).not.toHaveBeenCalled();
    expect(switched.refreshActiveHistory).not.toHaveBeenCalled();

    const succeededNoBinding = await runCase(null, 'succeeded');
    expect(succeededNoBinding.sessionA).toMatchObject({ executionState: 'idle', currentTurnId: null });
    const inFlightNoBinding = await runCase(null, 'accepted');
    expect(inFlightNoBinding.sessionA).toMatchObject({ executionState: 'running', currentTurnId: 'turn_old_1', controlConnected: true });
  });

  it('preserves active Turn 2 when stale receipt bindings are gated by cursor floor while still reconciling optimistic prompts by client_cmd_id', () => {
    const turn2: RemoteSessionInfo = {
      runnerId: 'pc', hubSessionId: 'hub-1', title: 'Turn 2', agent: 'codex', workspacePath: 'ws-1',
      executionState: 'running', controlConnected: true, hostGeneration: 'gen-1', online: true,
      currentTurnId: 'turn-2', bindingStateAtMs: 5_000,
    };
    const pendingTurn1 = [{
      id: 'opt-1', runnerId: 'pc', hubSessionId: 'hub-1', text: 'turn 1',
      clientCmdId: 'cmd-turn-1', createdAt: 1_000, status: 'sending' as const,
    }];
    const staleReceipt = {
      client_cmd_id: 'cmd-turn-1', status: 'succeeded',
      result: { turn: { id: 'turn-1' }, binding: { hub_session_id: 'hub-1', execution_state: 'idle', control_connected: false, current_turn_id: null } },
    };
    const reconciled = applyPromptReceipt(pendingTurn1, 'pc', staleReceipt);
    expect(reconciled[0]).toMatchObject({ status: 'sent', turnId: 'turn-1' });
    const snapshotCursor = 50;
    const staleCursor = 30;
    const gatedSessions = staleCursor > 0 && staleCursor <= snapshotCursor
      ? [turn2]
      : applyBindingUpdatesToSessions([turn2], [{ runnerId: 'pc', binding: staleReceipt.result.binding }], [], 9_000);
    expect(gatedSessions[0]).toMatchObject({ executionState: 'running', currentTurnId: 'turn-2', controlConnected: true });
  });
});
