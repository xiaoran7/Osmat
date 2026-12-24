import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  clearMatchingSessionDraft,
  executeUnknownOutcomeRetry,
  resolveLiveRetryHostGeneration,
} from '../src/lib/remoteCommandRetry';
import type { AgentHubControlPhase, OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import { buildSessionDraftScopeKey } from '../src/state/useSharedDraft';
import { createIdempotencyGuard, readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

describe('Live hostGeneration resolution and draft cleanup on unknown-outcome prompt retry', () => {
  it('dispatches live currentHostGeneration instead of stale retryCommand.hostGeneration while keeping clientCmdId', async () => {
    const command = { action: 'send_prompt', text: '重启后重试', acquire_control: true };
    const failedPrompt: OptimisticRemotePrompt = {
      id: 'opt_gen',
      runnerId: 'pc',
      hubSessionId: 'hub_gen',
      text: '重启后重试',
      clientCmdId: 'cmd_gen_1',
      createdAt: 1,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'gen_old', command },
    };
    let prompts = [failedPrompt];
    const dispatched: Array<{ hostGen: string; clientCmdId?: string; command: Record<string, unknown> }> = [];
    const onResentAccepted = vi.fn();

    const outcome = await executeUnknownOutcomeRetry({
      prompt: failedPrompt,
      currentHostGeneration: 'gen_live',
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
      refreshActiveHistory: async () => {},
      onResentAccepted,
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
      dispatchCommand: async (_runnerId, _hubSessionId, hostGen, cmd, clientCmdId) => {
        dispatched.push({ hostGen, clientCmdId, command: cmd });
        return { ok: true, status: 200, data: { receipt: { status: 'accepted', result: { turn: { id: 'turn_live' } } } } };
      },
    });

    expect(outcome).toBe('resent_ok');
    expect(dispatched).toEqual([{ hostGen: 'gen_live', clientCmdId: 'cmd_gen_1', command }]);
    expect(onResentAccepted).toHaveBeenCalledWith('turn_live');
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn_live', retryCommand: undefined });
  });

  it('updates stored retryCommand.hostGeneration when resend returns unknown outcome, 202, or throws', async () => {
    const command = { action: 'send_prompt', text: '再次不确定' };
    const makePrompt = (id: string): OptimisticRemotePrompt => ({
      id,
      runnerId: 'pc',
      hubSessionId: 'hub_gen',
      text: '再次不确定',
      clientCmdId: `cmd_${id}`,
      createdAt: 1,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'gen_old', command },
    });

    for (const errorCode of ['command_outcome_unknown', 'indeterminate'] as const) {
      let prompts = [makePrompt(errorCode)];
      const outcome = await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'gen_new',
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
        dispatchCommand: async () => ({ ok: false, status: 504, data: null, errorCode, errorMessage: '超时' }),
      });
      expect(outcome).toBe('resent_failed');
      expect(prompts[0]?.retryCommand).toEqual({ hostGeneration: 'gen_new', command });
    }

    let accepted202 = [makePrompt('202')];
    const outcome202 = await executeUnknownOutcomeRetry({
      prompt: accepted202[0]!,
      currentHostGeneration: 'gen_new',
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { accepted202 = updater(accepted202); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
      dispatchCommand: async () => ({ ok: true, status: 202, data: { receipt: { status: 'running' } } }),
    });
    expect(outcome202).toBe('resent_ok');
    expect(accepted202[0]?.retryCommand).toEqual({ hostGeneration: 'gen_new', command });

    let thrown = [makePrompt('throw')];
    const outcomeThrow = await executeUnknownOutcomeRetry({
      prompt: thrown[0]!,
      currentHostGeneration: 'gen_new',
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { thrown = updater(thrown); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
      dispatchCommand: async () => { throw new Error('network down'); },
    });
    expect(outcomeThrow).toBe('resent_failed');
    expect(thrown[0]?.retryCommand).toEqual({ hostGeneration: 'gen_new', command });
  });

  it('falls back to prompt.retryCommand.hostGeneration when currentHostGeneration is omitted or empty', async () => {
    const command = { action: 'send_prompt', text: '回退旧代次' };
    for (const currentHostGeneration of [undefined, '']) {
      const prompt: OptimisticRemotePrompt = {
        id: `opt_fb_${currentHostGeneration === undefined ? 'undef' : 'empty'}`,
        runnerId: 'pc',
        hubSessionId: 'hub_fb',
        text: '回退旧代次',
        clientCmdId: 'cmd_fb_1',
        createdAt: 1,
        status: 'failed',
        errorCode: 'indeterminate',
        retryCommand: { hostGeneration: 'gen_saved', command },
      };
      let prompts = [prompt];
      let usedHostGen = '';
      const outcome = await executeUnknownOutcomeRetry({
        prompt,
        ...(currentHostGeneration !== undefined ? { currentHostGeneration } : {}),
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
        dispatchCommand: async (_runnerId, _hubSessionId, hostGen) => {
          usedHostGen = hostGen;
          return { ok: true, status: 200, data: { receipt: { status: 'accepted', result: { turn: { id: 'turn_fb' } } } } };
        },
      });
      expect(outcome).toBe('resent_ok');
      expect(usedHostGen).toBe('gen_saved');
    }
  });

  it('resolves live hostGeneration strictly from the same online runner snapshot and clears matching draft on confirmed retry/reconcile', async () => {
    const mkRunner = (id: string, online: boolean, hostGeneration: string): RemoteRunnerInfo => ({
      id, online, hostGeneration, workspaces: [], workspaceLabels: {}, remoteFsSupported: false, candidates: [],
    });
    expect(resolveLiveRetryHostGeneration(
      'pc',
      [mkRunner('other', true, 'gen_other'), mkRunner('pc', false, 'gen_offline')],
      mkRunner('other', true, 'gen_other'),
      'gen_session',
      'gen_saved',
    )).toBe('gen_session');
    expect(resolveLiveRetryHostGeneration(
      'pc',
      [mkRunner('other', true, 'gen_other'), mkRunner('pc', true, 'gen_live')],
      mkRunner('pc', false, 'gen_offline'),
      'gen_old',
      'gen_saved',
    )).toBe('gen_live');

    const storage = new Map<string, string>();
    const localStorageStub = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    vi.stubGlobal('window', {
      localStorage: localStorageStub,
      sessionStorage: localStorageStub,
      location: { origin: 'http://localhost:3430', href: 'http://localhost:3430/', protocol: 'http:', hostname: 'localhost', pathname: '/', search: '' },
      matchMedia: () => ({ matches: false }),
      setTimeout,
      clearTimeout,
    });
    vi.stubGlobal('localStorage', localStorageStub);
    vi.stubGlobal('navigator', { onLine: true });

    const runAction = (prompt: OptimisticRemotePrompt, runners: RemoteRunnerInfo[], sessionHostGen: string) => {
      const activeSession = {
        runnerId: 'pc', hubSessionId: 'hub_1', hostGeneration: sessionHostGen,
        controlConnected: false, agent: 'codex', online: true, executionState: 'idle',
      } as RemoteSessionInfo;
      let sessions: RemoteSessionInfo[] = [activeSession];
      let prompts: OptimisticRemotePrompt[] = [prompt];
      let phase: AgentHubControlPhase = 'readonly';
      const schedule = vi.fn();
      const draftScope = { endpoint: 'https://hub.example', account: 'alice' };
      const params: UseAgentHubActionsParams = {
        runners, activeRunner: runners.find((r) => r.id === 'pc') ?? null, activeSession,
        sessionsRef: { current: sessions }, navigationEpochRef: { current: 1 },
        canonicalItems: [], optimisticPrompts: prompts, draftScope,
        setOptimisticPrompts: (u) => { prompts = typeof u === 'function' ? u(prompts) : u; },
        setSessions: (u) => { sessions = typeof u === 'function' ? u(sessions) : u; },
        setActiveTarget: vi.fn(), setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(),
        setControlPhase: (u) => { phase = typeof u === 'function' ? u(phase) : u; },
        refreshSnapshot: vi.fn(async () => {}), refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef: { current: createIdempotencyGuard() },
        timersRef: { current: { schedule, clearAll: vi.fn() } },
        onToastRef: { current: vi.fn() },
      };
      let actions!: ReturnType<typeof useAgentHubActions>;
      function Harness() { actions = useAgentHubActions(params); return null; }
      renderToStaticMarkup(createElement(Harness));
      return { actions, draftKey: buildSessionDraftScopeKey(prompt, draftScope), getState: () => ({ sessions, prompts, phase, schedule }) };
    };

    try {
      // 1) Workstation restart -> first-click retry sends live online runner hostGeneration, keeps clientCmdId, runs onAccepted & clears draft
      const restartPrompt: OptimisticRemotePrompt = {
        id: 'opt_restart', runnerId: 'pc', hubSessionId: 'hub_1', text: '重启后首击重试', rawText: '重启后首击重试',
        clientCmdId: 'cmd_restart_1', createdAt: 1, status: 'failed', errorCode: 'command_outcome_unknown',
        acquireControl: true, retryCommand: { hostGeneration: 'gen_old', command: { action: 'send_prompt', text: '重启后首击重试', acquire_control: true } },
      };
      const restartCtx = runAction(restartPrompt, [mkRunner('other', true, 'gen_other'), mkRunner('pc', true, 'gen_live')], 'gen_live');
      writeSessionDraft(restartCtx.draftKey, '重启后首击重试');
      expect(readSessionDraft(restartCtx.draftKey)).toBe('重启后首击重试');
      const sentBodies: Array<Record<string, unknown>> = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          sentBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return Response.json({ receipt: { status: 'accepted', client_cmd_id: 'cmd_restart_1', result: { turn: { id: 'turn_live_1' } } } });
        }
        return Response.json({ binding: null, cursor: 0, commands: [] });
      }));
      expect(await restartCtx.actions.retryOptimisticPrompt('opt_restart')).toBe(true);
      expect(sentBodies).toEqual([expect.objectContaining({ host_generation: 'gen_live', client_cmd_id: 'cmd_restart_1' })]);
      expect(restartCtx.getState().phase).toBe('controlled');
      expect(restartCtx.getState().sessions[0]?.currentTurnId).toBe('turn_live_1');
      expect(restartCtx.getState().schedule).toHaveBeenCalledWith('snap', expect.any(Function), 600);
      expect(readSessionDraft(restartCtx.draftKey)).toBe('');

      // 2) Reconciled command -> invokes onReconciled (onAccepted) without POST and clears matching draft, without clobbering edited draft
      const reconPrompt: OptimisticRemotePrompt = {
        ...restartPrompt, id: 'opt_recon', text: '已对账消息', rawText: '已对账消息', clientCmdId: 'cmd_recon_1',
      };
      const reconCtx = runAction(reconPrompt, [mkRunner('pc', true, 'gen_live')], 'gen_live');
      writeSessionDraft(reconCtx.draftKey, '已对账消息');
      const reconFetch = vi.fn(async () => Response.json({
        binding: { hub_session_id: 'hub_1', execution_state: 'running', control_connected: true, current_turn_id: 'turn_recon_1' },
        cursor: 5,
        commands: [{ command: { client_cmd_id: 'cmd_recon_1', hub_session_id: 'hub_1' }, receipt: { status: 'accepted', result: { turn: { id: 'turn_recon_1' } } } }],
      }));
      vi.stubGlobal('fetch', reconFetch);
      expect(await reconCtx.actions.retryOptimisticPrompt('opt_recon')).toBe(true);
      expect(reconFetch).toHaveBeenCalledTimes(1);
      expect(reconCtx.getState().phase).toBe('controlled');
      expect(reconCtx.getState().sessions[0]?.currentTurnId).toBe('turn_recon_1');
      expect(reconCtx.getState().schedule).toHaveBeenCalledWith('snap', expect.any(Function), 600);
      expect(readSessionDraft(reconCtx.draftKey)).toBe('');

      writeSessionDraft(reconCtx.draftKey, '用户后续新草稿');
      expect(clearMatchingSessionDraft(reconCtx.draftKey, '已对账消息')).toBe(false);
      expect(readSessionDraft(reconCtx.draftKey)).toBe('用户后续新草稿');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
