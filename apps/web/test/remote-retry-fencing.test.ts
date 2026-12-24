import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { executeUnknownOutcomeRetry } from '../src/lib/remoteCommandRetry';
import type { OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions, type ActiveRemoteTarget, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

describe('Unknown-outcome retry fencing, offline interception, and onReconciled', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('skips refreshActiveHistory(true) on session B when user switches sessions mid-retry via retryOptimisticPrompt', async () => {
    const makeSession = (hubSessionId: string): RemoteSessionInfo => ({
      runnerId: 'pc',
      hubSessionId,
      runnerName: 'PC',
      online: true,
      hostGeneration: 'g1',
      workspacePath: 'ws-1',
      agent: 'codex',
      controlConnected: true,
      executionState: 'idle',
      providerSessionId: `prov_${hubSessionId}`,
    });
    const sessionA = makeSession('hub_a');
    const sessionB = makeSession('hub_b');
    const retryCommand = { hostGeneration: 'g1', command: { action: 'send_prompt', text: '跨会话重试' } };
    const failedPrompt: OptimisticRemotePrompt = {
      id: 'opt_switch',
      runnerId: 'pc',
      hubSessionId: 'hub_a',
      text: '跨会话重试',
      clientCmdId: 'cmd_switch_1',
      createdAt: 1,
      status: 'failed',
      errorCode: 'indeterminate',
      acquireControl: true,
      retryCommand,
    };

    for (const mode of ['reconcile', 'resend'] as const) {
      let prompts = [failedPrompt];
      const navigationEpochRef = { current: 1 };
      const connectionEpochRef = { current: 1 };
      const activeTargetRef: { current: ActiveRemoteTarget | null } = {
        current: { runnerId: 'pc', hubSessionId: 'hub_a' },
      };
      const refreshedTargets: Array<ActiveRemoteTarget | null> = [];
      const setControlPhase = vi.fn();
      const setSessions = vi.fn();
      let resolveDetail!: (res: Response) => void;
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return Promise.resolve(Response.json({
            receipt: { client_cmd_id: 'cmd_switch_1', status: 'accepted', result: { turn: { id: 'turn_b_bg' } } },
          }));
        }
        return new Promise<Response>((resolve) => { resolveDetail = resolve; });
      }));

      const params: UseAgentHubActionsParams = {
        runners: [],
        sessionsRef: { current: [sessionA, sessionB] },
        navigationEpochRef,
        connectionEpochRef,
        activeTargetRef,
        activeSession: sessionA,
        activeRunner: null,
        canonicalItems: [],
        optimisticPrompts: prompts,
        setOptimisticPrompts: (updater) => {
          prompts = typeof updater === 'function' ? updater(prompts) : updater;
        },
        setSessions,
        setActiveTarget: vi.fn(),
        setControlPhase,
        setGlobalApprovals: vi.fn(),
        setGlobalQuestions: vi.fn(),
        refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory: vi.fn(async () => { refreshedTargets.push(activeTargetRef.current); }),
        idempotencyRef: { current: createIdempotencyGuard() },
        timersRef: { current: createTimerBag() },
        onToastRef: { current: vi.fn() },
      };

      let retryOptimisticPrompt!: ReturnType<typeof useAgentHubActions>['retryOptimisticPrompt'];
      function Harness() {
        retryOptimisticPrompt = useAgentHubActions(params).retryOptimisticPrompt;
        return null;
      }
      renderToStaticMarkup(createElement(Harness));

      const retryPromise = retryOptimisticPrompt('opt_switch');
      await vi.waitFor(() => expect(resolveDetail).toBeTypeOf('function'));

      // User switches to session B while retry detail lookup is in flight
      navigationEpochRef.current += 1;
      activeTargetRef.current = { runnerId: 'pc', hubSessionId: 'hub_b' };

      resolveDetail(Response.json({
        binding: null,
        cursor: 10,
        commands: mode === 'reconcile'
          ? [{
              command: { client_cmd_id: 'cmd_switch_1', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command },
              receipt: { status: 'accepted', result: { turn: { id: 'turn_rec' } } },
            }]
          : [],
      }));

      expect(await retryPromise).toBe(true);
      expect(prompts[0]?.status).toBe('sent');
      expect(setSessions).toHaveBeenCalledTimes(1); // onReconciled / onResentAccepted updated session A turn state
      expect(refreshedTargets).toEqual([]);
      expect(setControlPhase).not.toHaveBeenCalled();
    }
  });

  it('drops stale optimistic updates, haptics, toasts, onReconciled, and onResentAccepted when connection epoch advances or offline', async () => {
    const retryCommand = { hostGeneration: 'g1', command: { action: 'send_prompt', text: '切号重连' } };
    const failedPrompt: OptimisticRemotePrompt = {
      id: 'opt_epoch',
      runnerId: 'pc',
      hubSessionId: 'hub_a',
      text: '切号重连',
      clientCmdId: 'cmd_epoch_1',
      createdAt: 1,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      acquireControl: true,
      retryCommand,
    };

    // 0) Offline interception fires when connection is current, and stays silent when connection is already stale
    vi.stubGlobal('navigator', { onLine: false });
    const offToast = vi.fn();
    const offHaptic = vi.fn();
    expect(await executeUnknownOutcomeRetry({
      prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: vi.fn(),
      refreshActiveHistory: vi.fn(async () => {}), isConnectionCurrent: () => false, onHaptic: offHaptic, onToast: offToast,
    })).toBe('resent_failed');
    expect(offHaptic).not.toHaveBeenCalled();
    expect(offToast).not.toHaveBeenCalled();
    expect(await executeUnknownOutcomeRetry({
      prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: vi.fn(),
      refreshActiveHistory: vi.fn(async () => {}), isConnectionCurrent: () => true, onHaptic: offHaptic, onToast: offToast,
    })).toBe('resent_failed');
    expect(offHaptic).toHaveBeenCalledWith('reject');
    expect(offToast).toHaveBeenCalledTimes(1);
    vi.stubGlobal('navigator', { onLine: true });

    // 1) Accepted with late receipt (reconcile path): calls onReconciled when current (both accepted receipt and in-flight without receipt), suppresses when connection epoch advances
    const onReconciledCurrent = vi.fn();
    expect(await executeUnknownOutcomeRetry({
      prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: vi.fn(),
      refreshActiveHistory: vi.fn(async () => {}), isConnectionCurrent: () => true, canRefreshActiveHistory: () => true,
      onReconciled: onReconciledCurrent,
      fetchDetail: async () => ({
        ok: true, status: 200,
        data: {
          binding: { hub_session_id: 'hub_a', execution_state: 'running', control_connected: true },
          cursor: 2,
          commands: [{
            command: { client_cmd_id: 'cmd_epoch_1', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command },
            receipt: { status: 'accepted', result: { turn: { id: 't_late_ok' } } },
          }],
        },
      }),
    })).toBe('reconciled');
    expect(onReconciledCurrent).toHaveBeenCalledWith('t_late_ok', expect.objectContaining({ hub_session_id: 'hub_a' }));

    const onReconciledInFlight = vi.fn();
    expect(await executeUnknownOutcomeRetry({
      prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: vi.fn(),
      refreshActiveHistory: vi.fn(async () => {}), isConnectionCurrent: () => true, canRefreshActiveHistory: () => true,
      onReconciled: onReconciledInFlight,
      fetchDetail: async () => ({
        ok: true, status: 200,
        data: {
          binding: { hub_session_id: 'hub_a', execution_state: 'running', control_connected: true },
          cursor: 3,
          commands: [{
            command: { client_cmd_id: 'cmd_epoch_1', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command },
          }],
        },
      }),
    })).toBe('reconciled');
    expect(onReconciledInFlight).toHaveBeenCalledWith(undefined, expect.objectContaining({ hub_session_id: 'hub_a' }));

    let connEpoch = 1;
    const setPromptsReconcile = vi.fn();
    const hapticReconcile = vi.fn();
    const toastReconcile = vi.fn();
    const refreshReconcile = vi.fn(async () => {});
    const onAcceptedReconcile = vi.fn();
    const onReconciledStale = vi.fn();
    let resolveDetail!: (value: { ok: boolean; status: number; data: { binding: null; cursor: number; commands: unknown[] } }) => void;

    const p1 = executeUnknownOutcomeRetry({
      prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: setPromptsReconcile,
      refreshActiveHistory: refreshReconcile, isConnectionCurrent: () => connEpoch === 1, canRefreshActiveHistory: () => true,
      onHaptic: hapticReconcile, onToast: toastReconcile, onResentAccepted: onAcceptedReconcile, onReconciled: onReconciledStale,
      fetchDetail: async () => new Promise((resolve) => { resolveDetail = resolve as typeof resolveDetail; }),
    });
    expect(setPromptsReconcile).toHaveBeenCalledTimes(1); // initial failed -> sending
    connEpoch = 2;
    resolveDetail({
      ok: true, status: 200,
      data: {
        binding: null, cursor: 1,
        commands: [{
          command: { client_cmd_id: 'cmd_epoch_1', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command },
          receipt: { status: 'succeeded', result: { turn: { id: 't_stale' } } },
        }],
      },
    });
    expect(await p1).toBe('resent_failed');
    expect(setPromptsReconcile).toHaveBeenCalledTimes(1);
    expect(hapticReconcile).not.toHaveBeenCalled();
    expect(toastReconcile).not.toHaveBeenCalled();
    expect(onReconciledStale).not.toHaveBeenCalled();
    expect(onAcceptedReconcile).not.toHaveBeenCalled();
    expect(refreshReconcile).not.toHaveBeenCalled();

    // 2) Connection epoch advances during dispatchCommand (resend + catch paths)
    for (const shouldThrow of [false, true]) {
      let epoch = 1;
      const setPrompts = vi.fn();
      const onHaptic = vi.fn();
      const onToast = vi.fn();
      const onResentAccepted = vi.fn();
      const refresh = vi.fn(async () => {});
      let settleDispatch!: () => void;

      const attempt = executeUnknownOutcomeRetry({
        prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: setPrompts, refreshActiveHistory: refresh,
        isConnectionCurrent: () => epoch === 1, canRefreshActiveHistory: () => true,
        onHaptic, onToast, onResentAccepted,
        fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
        dispatchCommand: () => new Promise((resolve, reject) => {
          settleDispatch = () => {
            if (shouldThrow) reject(new Error('network reset'));
            else resolve({ ok: true, status: 200, data: { receipt: { status: 'accepted', result: { turn: { id: 't_stale_2' } } } } });
          };
        }),
      });
      await vi.waitFor(() => expect(settleDispatch).toBeTypeOf('function'));
      expect(setPrompts).toHaveBeenCalledTimes(1);
      epoch = 2;
      settleDispatch();
      expect(await attempt).toBe('resent_failed');
      expect(setPrompts).toHaveBeenCalledTimes(1);
      expect(onHaptic).not.toHaveBeenCalled();
      expect(onToast).not.toHaveBeenCalled();
      expect(onResentAccepted).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    }

    // 3) retryOptimisticPrompt suppresses stale onReconciled/onResentAccepted/refresh when connectionEpochRef advances mid-retry
    const sessionA: RemoteSessionInfo = {
      runnerId: 'pc', hubSessionId: 'hub_a', runnerName: 'PC', online: true, hostGeneration: 'g1',
      workspacePath: 'ws-1', agent: 'codex', controlConnected: true, executionState: 'idle', providerSessionId: 'prov_a',
    };
    const connectionEpochRef = { current: 1 };
    const navigationEpochRef = { current: 1 };
    const activeTargetRef: { current: ActiveRemoteTarget | null } = { current: { runnerId: 'pc', hubSessionId: 'hub_a' } };
    const setSessions = vi.fn();
    const setControlPhase = vi.fn();
    const refreshActiveHistory = vi.fn(async () => {});
    const onToast = vi.fn();
    let resolveHookDetail!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveHookDetail = resolve; })));

    let retryOptimisticPrompt!: ReturnType<typeof useAgentHubActions>['retryOptimisticPrompt'];
    renderToStaticMarkup(createElement(function Harness() {
      retryOptimisticPrompt = useAgentHubActions({
        runners: [], sessionsRef: { current: [sessionA] }, navigationEpochRef, connectionEpochRef, activeTargetRef,
        activeSession: sessionA, activeRunner: null, canonicalItems: [], optimisticPrompts: [failedPrompt],
        setOptimisticPrompts: vi.fn(), setSessions, setActiveTarget: vi.fn(), setControlPhase,
        setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(), refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory, idempotencyRef: { current: createIdempotencyGuard() },
        timersRef: { current: createTimerBag() }, onToastRef: { current: onToast },
      }).retryOptimisticPrompt;
      return null;
    }));
    const hookRetry = retryOptimisticPrompt('opt_epoch');
    await vi.waitFor(() => expect(resolveHookDetail).toBeTypeOf('function'));
    connectionEpochRef.current += 1;
    resolveHookDetail(Response.json({
      binding: null, cursor: 5,
      commands: [{ command: { client_cmd_id: 'cmd_epoch_1', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command }, receipt: { status: 'accepted', result: { turn: { id: 't_hook_stale' } } } }],
    }));
    expect(await hookRetry).toBe(false);
    expect(setSessions).not.toHaveBeenCalled();
    expect(setControlPhase).not.toHaveBeenCalled();
    expect(refreshActiveHistory).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });
});
