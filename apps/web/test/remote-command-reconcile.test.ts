import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  applyDispatchOutcomeToOptimisticPrompt,
  canInterruptAfterStart,
  createUnknownOutcomeRetryCallbacks,
  executeUnknownOutcomeRetry,
  hasPendingAsyncStart,
  isUnknownOutcomeError,
  promptWithReceipt,
} from '../src/lib/remoteCommandRetry';
import {
  applyBindingUpdatesToSessions,
  applyPromptReceipt,
  transitionControlFsm,
  type AgentHubControlPhase,
  type OptimisticRemotePrompt,
} from '../src/state/agentHubFsm';
import { makeRemoteTestSession } from './helpers/agentHubActionsHarness';

const { reactHarness } = await vi.hoisted(async () => {
  const { createReactHookHarness } = await import('./helpers/reactHookHarness');
  return { reactHarness: createReactHookHarness() };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: reactHarness.useState.bind(reactHarness),
    useRef: reactHarness.useRef.bind(reactHarness),
    useMemo: reactHarness.useMemo.bind(reactHarness),
    useCallback: reactHarness.useCallback.bind(reactHarness),
    useEffect: reactHarness.useEffect.bind(reactHarness),
    useLayoutEffect: reactHarness.useEffect.bind(reactHarness),
    useSyncExternalStore: reactHarness.useSyncExternalStore.bind(reactHarness),
    useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
  };
});

vi.mock('../src/state/agentHubPreload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/agentHubPreload')>();
  return {
    ...actual,
    createRemotePreloader: () => ({
      resync: vi.fn(),
      clear: vi.fn(),
      update: vi.fn(),
      warm: vi.fn(),
      accept: vi.fn(),
      waitInFlight: vi.fn(async () => false),
    }),
  };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: () => ({ attach: () => () => {} }),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: () => () => {},
    reviveRemoteStreams: vi.fn(() => true),
  };
});

import { useAgentHubStore } from '../src/state/useAgentHubStore';

function stubMinimalBrowserGlobals() {
  vi.stubGlobal('window', {
    location: {
      href: 'https://osmat.example.test/',
      hostname: 'osmat.example.test',
      protocol: 'https:',
      origin: 'https://osmat.example.test',
      port: '',
      pathname: '/',
    },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  });
  vi.stubGlobal('document', { hidden: false, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal('navigator', { onLine: true });
}

describe('Remote v3 reconciliation behavioral probes (N=20)', () => {
  afterEach(() => {
    reactHarness.reset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('Probe 1A: reconciles HTTP failure and turnId after early turnless SSE receipt, while protecting confirmed turnId', async () => {
    let droppedFailures = 0;
    let droppedTurnIds = 0;
    let overwrittenConfirmed = 0;

    for (let i = 0; i < 20; i += 1) {
      const cmdIdFail = `cmd-1a-fail-${i}`;
      const baseFail: OptimisticRemotePrompt = {
        id: `opt-1a-fail-${i}`,
        runnerId: 'pc',
        hubSessionId: `hub-1a-${i}`,
        text: `prompt fail ${i}`,
        clientCmdId: cmdIdFail,
        createdAt: 1000 + i,
        status: 'sending',
        retryCommand: { hostGeneration: 'gen-1', command: { action: 'send_prompt', text: `prompt fail ${i}`, acquire_control: true } },
      };

      // Early SSE running receipt without turnId flips sending -> turnless sent
      const afterEarlySseFail = applyPromptReceipt([baseFail], 'pc', {
        client_cmd_id: cmdIdFail,
        status: 'running',
      });
      expect(afterEarlySseFail[0]?.status).toBe('sent');
      expect(afterEarlySseFail[0]?.turnId).toBeUndefined();

      // HTTP POST settles with failure
      const afterHttpFail = applyDispatchOutcomeToOptimisticPrompt(
        afterEarlySseFail,
        (it) => it.id === baseFail.id,
        { ok: false, status: 500, data: null, errorCode: 'command_outcome_unknown', errorMessage: '未收到工作站回执' },
        baseFail.retryCommand,
      );
      if (afterHttpFail[0]?.status !== 'failed') droppedFailures += 1;

      // Early SSE turnless receipt followed by HTTP success carrying turn.id
      const cmdIdOk = `cmd-1a-ok-${i}`;
      const baseOk: OptimisticRemotePrompt = {
        ...baseFail,
        id: `opt-1a-ok-${i}`,
        clientCmdId: cmdIdOk,
      };
      const afterEarlySseOk = applyPromptReceipt([baseOk], 'pc', {
        client_cmd_id: cmdIdOk,
        status: i % 2 === 0 ? 'running' : 'accepted',
      });
      expect(afterEarlySseOk[0]?.status).toBe('sent');
      expect(afterEarlySseOk[0]?.turnId).toBeUndefined();

      const expectedTurnId = `turn-1a-${i}`;
      const afterHttpOk = applyDispatchOutcomeToOptimisticPrompt(
        afterEarlySseOk,
        (it) => it.id === baseOk.id,
        {
          ok: true,
          status: 200,
          data: { receipt: { client_cmd_id: cmdIdOk, status: 'accepted', result: { turn: { id: expectedTurnId } } } },
        },
        baseOk.retryCommand,
      );
      if (afterHttpOk[0]?.turnId !== expectedTurnId) droppedTurnIds += 1;

      // Confirmed turnId must NEVER be overwritten by a failed HTTP outcome or stale receipt
      const confirmed = afterHttpOk[0]!;
      const afterLateHttpFail = applyDispatchOutcomeToOptimisticPrompt(
        [confirmed],
        (it) => it.id === confirmed.id,
        { ok: false, status: 504, data: null, errorCode: 'command_outcome_unknown', errorMessage: 'timeout' },
        baseOk.retryCommand,
      );
      const afterStaleRejected = promptWithReceipt(confirmed, {
        client_cmd_id: cmdIdOk,
        status: 'rejected',
        code: 'turn_changed',
      });
      const afterStaleTurn = promptWithReceipt(confirmed, {
        client_cmd_id: cmdIdOk,
        status: 'accepted',
        result: { turn: { id: `turn-stale-${i}` } },
      });
      if (
        afterLateHttpFail[0]?.status !== 'sent' ||
        afterLateHttpFail[0]?.turnId !== expectedTurnId ||
        afterStaleRejected.status !== 'sent' ||
        afterStaleRejected.turnId !== expectedTurnId ||
        afterStaleTurn.turnId !== expectedTurnId
      ) {
        overwrittenConfirmed += 1;
      }
    }

    expect(droppedFailures).toBe(0);
    expect(droppedTurnIds).toBe(0);
    expect(overwrittenConfirmed).toBe(0);
  });

  it('Probe 1A (retry path): executeUnknownOutcomeRetry reconciles turnless sent prompts on early SSE receipt', async () => {
    const command = { action: 'send_prompt', text: 'retry early sse', acquire_control: true };
    let prompts: OptimisticRemotePrompt[] = [{
      id: 'opt-retry-sse-1',
      runnerId: 'pc',
      hubSessionId: 'hub-retry-sse',
      text: 'retry early sse',
      clientCmdId: 'cmd-retry-sse-1',
      createdAt: 1000,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'gen-1', command },
    }];

    const outcome = await executeUnknownOutcomeRetry({
      prompt: prompts[0]!,
      currentHostGeneration: 'gen-1',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { prompts = u(prompts); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 10, commands: [] } }),
      dispatchCommand: async (_r, _h, _g, _c, clientCmdId) => {
        // Early SSE running receipt arrives before HTTP POST settles
        prompts = applyPromptReceipt(prompts, 'pc', { client_cmd_id: clientCmdId!, status: 'running' });
        expect(prompts[0]?.status).toBe('sent');
        expect(prompts[0]?.turnId).toBeUndefined();
        return {
          ok: true,
          status: 200,
          data: { receipt: { client_cmd_id: clientCmdId, status: 'accepted', result: { turn: { id: 'turn-attached-1' } } } },
          outcome: 'executed' as const,
          clientCmdId: clientCmdId!,
        };
      },
    });

    expect(outcome).toBe('resent_ok');
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn-attached-1', retryCommand: undefined });
  });

  it('Probe 1B: interim binding heartbeats with currentTurnId === null do not drop Stop clicks, with zero mis-cancels', () => {
    let droppedStops = 0;
    let misCancels = 0;

    for (let i = 0; i < 20; i += 1) {
      const requestedAt = 1000 + i * 10;
      const baseSession: RemoteSessionInfo = {
        ...makeRemoteTestSession(`hub-1b-${i}`),
        hostGeneration: 'gen-1',
        executionState: 'idle',
        controlConnected: true,
        currentTurnId: null,
        bindingStateAtMs: requestedAt + 50,
      };
      const started = {
        ok: true,
        status: 200,
        data: { receipt: { status: 'accepted', result: { turn: { id: `turn-1b-${i}` } } } },
      };

      if (!canInterruptAfterStart(baseSession, 'gen-1', requestedAt, started)) {
        droppedStops += 1;
      }

      // Guard 1: different active turn must never be mis-canceled
      if (canInterruptAfterStart({ ...baseSession, executionState: 'running', currentTurnId: `turn-other-${i}` }, 'gen-1', requestedAt, started)) {
        misCancels += 1;
      }
      // Guard 2: hostGeneration mismatch must never be mis-canceled
      if (canInterruptAfterStart({ ...baseSession, hostGeneration: 'gen-2' }, 'gen-1', requestedAt, started)) {
        misCancels += 1;
      }
      // Guard 3: releasing_control must never be mis-canceled
      if (canInterruptAfterStart({ ...baseSession, executionState: 'releasing_control' }, 'gen-1', requestedAt, started)) {
        misCancels += 1;
      }
    }

    expect(droppedStops).toBe(0);
    expect(misCancels).toBe(0);
  });

  it('Probe 1C: refreshes stale steer payloads on not_found/terminal_failure and breaks HTTP 409 turn_changed/turn_not_active loops', async () => {
    let staleTurnReplays = 0;
    let stuckUnknownLoops = 0;
    let totalWrites = 0;

    for (let i = 0; i < 20; i += 1) {
      const oldTurnId = `turn-old-${i}`;
      const cmdId = `cmd-1c-${i}`;
      const staleSteerCmd = {
        action: 'send_prompt',
        text: `steer retry ${i}`,
        acquire_control: false,
        expected_turn_id: oldTurnId,
      };
      const makeSteerPrompt = (id: string): OptimisticRemotePrompt => ({
        id,
        runnerId: 'pc',
        hubSessionId: `hub-1c-${i}`,
        text: `steer retry ${i}`,
        rawText: `steer retry ${i}`,
        clientCmdId: cmdId,
        createdAt: 2000 + i,
        status: 'failed',
        errorCode: 'command_outcome_unknown',
        acquireControl: false,
        expectedTurnId: oldTurnId,
        permissionMode: 'auto',
        model: 'gpt-5',
        retryCommand: { hostGeneration: 'gen-1', command: staleSteerCmd },
      });

      // Part 1: not_found (even i) and terminal_failure (odd i) refresh steer payload against binding.current_turn_id
      let prompts1 = [makeSteerPrompt(`opt-1c-refresh-${i}`)];
      let sentCommand: Record<string, unknown> | undefined;
      const isTerminalFailure = i % 2 === 1;
      const liveTurnId = i % 4 === 0 ? null : `turn-newer-${i}`;

      const res1 = await executeUnknownOutcomeRetry({
        prompt: prompts1[0]!,
        currentHostGeneration: 'gen-1',
        inFlightIds: new Set(),
        setOptimisticPrompts: (u) => { prompts1 = u(prompts1); },
        refreshActiveHistory: async () => {},
        makeCmdId: () => `cmd-1c-fresh-${i}`,
        fetchDetail: async () => ({
          ok: true,
          status: 200,
          data: {
            binding: {
              hub_session_id: `hub-1c-${i}`,
              workspace_path: '/repo',
              execution_state: liveTurnId ? 'running' : 'idle',
              control_connected: true,
              current_turn_id: liveTurnId,
            },
            cursor: 50,
            commands: isTerminalFailure
              ? [{
                  command: { client_cmd_id: cmdId, hub_session_id: `hub-1c-${i}`, host_generation: 'gen-1', command: staleSteerCmd },
                  receipt: { client_cmd_id: cmdId, status: 'rejected', code: 'turn_changed' },
                }]
              : [],
          },
        }),
        dispatchCommand: async (_r, _h, _g, command, activeCmdId) => {
          totalWrites += 1;
          sentCommand = command;
          if (command.expected_turn_id) {
            return {
              ok: false,
              status: 409,
              data: null,
              errorCode: 'turn_changed',
              errorMessage: '当前回合已变更',
              outcome: 'failed' as const,
              clientCmdId: activeCmdId!,
            };
          }
          return {
            ok: true,
            status: 200,
            data: { receipt: { client_cmd_id: activeCmdId, status: 'accepted', result: { turn: { id: `turn-ok-${i}` } } } },
            outcome: 'executed' as const,
            clientCmdId: activeCmdId!,
          };
        },
      });

      if (res1 !== 'resent_ok' || sentCommand?.expected_turn_id !== undefined || sentCommand?.acquire_control !== true) {
        staleTurnReplays += 1;
      }

      // Part 2: pre-receipt HTTP 409 turn_changed / turn_not_active with data: null must NOT reset to command_outcome_unknown
      let prompts2 = [makeSteerPrompt(`opt-1c-409-${i}`)];
      const conflictCode = i % 2 === 0 ? 'turn_changed' : 'turn_not_active';
      const res2 = await executeUnknownOutcomeRetry({
        prompt: prompts2[0]!,
        currentHostGeneration: 'gen-1',
        inFlightIds: new Set(),
        setOptimisticPrompts: (u) => { prompts2 = u(prompts2); },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({ ok: false, status: 503, data: null }),
        dispatchCommand: async (_r, _h, _g, _c, activeCmdId) => ({
          ok: false,
          status: 409,
          data: null,
          errorCode: conflictCode,
          errorMessage: '当前回合已变更',
          outcome: 'failed' as const,
          clientCmdId: activeCmdId!,
        }),
      });

      if (
        res2 !== 'resent_failed' ||
        isUnknownOutcomeError(prompts2[0]?.errorCode) ||
        prompts2[0]?.errorCode !== conflictCode ||
        prompts2[0]?.retryCommand !== undefined
      ) {
        stuckUnknownLoops += 1;
      }
    }

    expect(staleTurnReplays).toBe(0);
    expect(stuckUnknownLoops).toBe(0);
    expect(totalWrites).toBe(20);
  });

  it('Probe 1C (same-turn): preserves expected_turn_id and acquire_control: false when binding.current_turn_id still matches', async () => {
    const steerCmd = {
      action: 'send_prompt',
      text: 'still same turn',
      acquire_control: false,
      expected_turn_id: 'turn-same-1',
    };
    let prompts: OptimisticRemotePrompt[] = [{
      id: 'opt-same-turn',
      runnerId: 'pc',
      hubSessionId: 'hub-same',
      text: 'still same turn',
      clientCmdId: 'cmd-same-1',
      createdAt: 3000,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      acquireControl: false,
      expectedTurnId: 'turn-same-1',
      retryCommand: { hostGeneration: 'gen-1', command: steerCmd },
    }];
    let dispatchedCmd: Record<string, unknown> | undefined;

    const res = await executeUnknownOutcomeRetry({
      prompt: prompts[0]!,
      currentHostGeneration: 'gen-1',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { prompts = u(prompts); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({
        ok: true,
        status: 200,
        data: {
          binding: {
            hub_session_id: 'hub-same',
            workspace_path: '/repo',
            execution_state: 'running',
            control_connected: true,
            current_turn_id: 'turn-same-1',
          },
          cursor: 12,
          commands: [],
        },
      }),
      dispatchCommand: async (_r, _h, _g, command, activeCmdId) => {
        dispatchedCmd = command;
        return {
          ok: true,
          status: 200,
          data: { receipt: { client_cmd_id: activeCmdId, status: 'accepted' } },
          outcome: 'executed' as const,
          clientCmdId: activeCmdId!,
        };
      },
    });

    expect(res).toBe('resent_ok');
    expect(dispatchedCmd).toEqual(steerCmd);
  });

  it('Probe 1D (N=20, useAgentHubStore): promoted steer retry restores immediate Stop with controlConnected and turn-2', async () => {
    vi.useFakeTimers();
    stubMinimalBrowserGlobals();
    let blockedStops = 0;
    let totalInterruptWrites = 0;

    for (let i = 0; i < 20; i += 1) {
      const hubSessionId = `hub-steer-promoted-${i}`;
      let turnEnded = false;
      let sendAttempts = 0;
      const postedCommands: Array<Record<string, unknown>> = [];

      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/v3/remote/sessions') && !url.includes(`/v3/remote/sessions/pc/${hubSessionId}`)) {
          if (sendAttempts >= 2) {
            return new Promise<Response>(() => {});
          }
          return Response.json({
            ok: true,
            cursor: turnEnded ? 20 : 10,
            runners: [{ runner_id: 'pc', online: true, host_generation: 'gen-1' }],
            sessions: [{
              runner_id: 'pc',
              hub_session_id: hubSessionId,
              title: hubSessionId,
              agent: 'codex',
              workspace_path: '/repo',
              execution_state: turnEnded ? 'idle' : 'running',
              control_connected: !turnEnded,
              current_turn_id: turnEnded ? null : 'turn-1',
              host_generation: 'gen-1',
              online: true,
            }],
          });
        }
        if (url.includes('/v3/remote/runners/pc/commands') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body ?? '{}')) as { client_cmd_id: string; command: Record<string, unknown> };
          postedCommands.push(body.command);
          if (body.command.action === 'send_prompt') {
            sendAttempts += 1;
            if (sendAttempts === 1) {
              return Response.json({ error: 'gateway_timeout' }, { status: 504 });
            }
            return Response.json({
              receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'turn-2' } } },
            });
          }
          if (body.command.action === 'interrupt') {
            totalInterruptWrites += 1;
            return Response.json({ receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' } });
          }
        }
        if (url.includes(`/v3/remote/sessions/pc/${hubSessionId}`)) {
          return Response.json({
            binding: sendAttempts >= 2 ? null : {
              hub_session_id: hubSessionId,
              workspace_path: '/repo',
              execution_state: turnEnded ? 'idle' : 'running',
              control_connected: !turnEnded,
              current_turn_id: turnEnded ? null : 'turn-1',
              host_generation: 'gen-1',
            },
            cursor: turnEnded ? 20 : 10,
            commands: [],
            events: [],
          });
        }
        return Response.json({ ok: true });
      }));

      const mounted = reactHarness.mount(() => useAgentHubStore({
        agentHubBaseUrl: 'https://hub.example.test',
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: `auth-${i}`,
        initialTarget: { runnerId: 'pc', hubSessionId },
        onToast: () => {},
      }));
      const flush = async () => {
        await vi.advanceTimersByTimeAsync(0);
        mounted.rerender();
      };

      await flush();
      expect(mounted.get().activeSession?.currentTurnId).toBe('turn-1');

      const firstOk = await mounted.get().sendOptimisticPrompt(`steer prompt ${i}`, {
        acquireControl: false,
        expectedTurnId: 'turn-1',
      });
      await flush();
      expect(firstOk).toBe(false);
      const failedItem = mounted.get().activeItems.find((it) => it.optimisticStatus === 'failed');
      expect(failedItem?.optimisticId).toBeTruthy();

      // Target turn ends and session becomes readonly before retry
      turnEnded = true;
      await mounted.get().refreshSnapshot({ silent: true });
      await flush();
      expect(mounted.get().activeSession?.controlConnected).toBe(false);
      expect(mounted.get().activeSession?.currentTurnId).toBeNull();
      expect(mounted.get().controlPhase).toBe('readonly');

      const retryOk = await mounted.get().retryOptimisticPrompt(failedItem!.optimisticId!);
      await flush();
      expect(retryOk).toBe(true);
      expect(mounted.get().activeSession?.controlConnected).toBe(true);
      expect(mounted.get().activeSession?.currentTurnId).toBe('turn-2');
      expect(mounted.get().controlPhase).toBe('controlled');

      const stopOk = await mounted.get().sendSessionCommand({ action: 'interrupt' }, '中断当前回合');
      await flush();
      if (!stopOk) blockedStops += 1;
      expect(postedCommands.some((c) => c.action === 'send_prompt' && c.acquire_control === true && c.expected_turn_id === undefined)).toBe(true);
      expect(postedCommands.some((c) => c.action === 'interrupt')).toBe(true);

      mounted.unmount();
    }

    expect(blockedStops).toBe(0);
    expect(totalInterruptWrites).toBe(20);
  });

  it('promoted steer retry edge cases: non-promoted steer, HTTP 202 async, navigation away, active interrupting, and thrown dispatch recovery', async () => {
    const makeCallbacksHarness = (opts: {
      prompt: Pick<OptimisticRemotePrompt, 'runnerId' | 'hubSessionId' | 'acquireControl' | 'rawText' | 'text'>;
      initialPhase?: AgentHubControlPhase;
      canRefresh?: boolean;
    }) => {
      let controlPhase: AgentHubControlPhase = opts.initialPhase ?? 'readonly';
      let sessions: RemoteSessionInfo[] = [{
        ...makeRemoteTestSession(opts.prompt.hubSessionId, opts.prompt.runnerId),
        controlConnected: false,
        currentTurnId: null,
        executionState: 'idle',
      }];
      const setControlPhase = vi.fn((updater: (prev: AgentHubControlPhase) => AgentHubControlPhase) => {
        controlPhase = updater(controlPhase);
      });
      const callbacks = createUnknownOutcomeRetryCallbacks({
        prompt: opts.prompt,
        draftScopeKey: `scope:${opts.prompt.hubSessionId}`,
        hostGen: 'gen-1',
        startedAt: Date.now(),
        runners: [],
        isConnectionCurrent: () => true,
        canRefreshActiveHistory: () => opts.canRefresh ?? true,
        setSessions: (updater) => { sessions = updater(sessions); },
        setControlPhase,
        applyBindingUpdates: applyBindingUpdatesToSessions,
        transitionControl: transitionControlFsm,
        scheduleSnapshot: vi.fn(),
      });
      return {
        callbacks,
        setControlPhase,
        getPhase: () => controlPhase,
        getSession: () => sessions[0]!,
      };
    };

    // 1. Non-promoted steer retry (same turn): single-arg onResentAccepted, applyTurnStartFallback exits early
    const sameTurnSteer: OptimisticRemotePrompt = {
      id: 'opt-edge-same',
      runnerId: 'pc',
      hubSessionId: 'hub-edge-same',
      text: 'same turn',
      clientCmdId: 'cmd-edge-same',
      createdAt: 1000,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      acquireControl: false,
      expectedTurnId: 'turn-1',
      retryCommand: { hostGeneration: 'gen-1', command: { action: 'send_prompt', text: 'same turn', acquire_control: false, expected_turn_id: 'turn-1' } },
    };
    const sameHarness = makeCallbacksHarness({ prompt: sameTurnSteer });
    const sameSpy = vi.fn((turnId?: string, acquiredControl?: boolean) => sameHarness.callbacks.onResentAccepted(turnId, acquiredControl));
    let samePrompts = [sameTurnSteer];
    await executeUnknownOutcomeRetry({
      prompt: sameTurnSteer,
      currentHostGeneration: 'gen-1',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { samePrompts = u(samePrompts); },
      refreshActiveHistory: async () => {},
      onResentAccepted: sameSpy,
      fetchDetail: async () => ({
        ok: true,
        status: 200,
        data: {
          binding: { hub_session_id: 'hub-edge-same', workspace_path: '/repo', execution_state: 'running', control_connected: true, current_turn_id: 'turn-1' },
          cursor: 5,
          commands: [],
        },
      }),
      dispatchCommand: async (_r, _h, _g, _c, cid) => ({
        ok: true,
        status: 200,
        data: { receipt: { client_cmd_id: cid, status: 'accepted', result: { turn: { id: 'turn-1' } } } },
        outcome: 'executed' as const,
        clientCmdId: cid!,
      }),
    });
    expect(sameSpy).toHaveBeenCalledTimes(1);
    expect(sameSpy).toHaveBeenCalledWith('turn-1');
    expect(sameHarness.getPhase()).toBe('readonly');
    expect(sameHarness.getSession().controlConnected).toBe(false);

    // 2. HTTP 202 async response on promoted steer: skips onResentAccepted, hasPendingAsyncStart stays true
    const asyncSteer: OptimisticRemotePrompt = {
      ...sameTurnSteer,
      id: 'opt-edge-202',
      hubSessionId: 'hub-edge-202',
      clientCmdId: 'cmd-edge-202',
    };
    const asyncSpy = vi.fn();
    let asyncPrompts = [asyncSteer];
    const asyncOutcome = await executeUnknownOutcomeRetry({
      prompt: asyncSteer,
      currentHostGeneration: 'gen-1',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { asyncPrompts = u(asyncPrompts); },
      refreshActiveHistory: async () => {},
      onResentAccepted: asyncSpy,
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 6, commands: [] } }),
      dispatchCommand: async (_r, _h, _g, _c, cid) => ({
        ok: true,
        status: 202,
        data: { queued: true },
        outcome: 'executed' as const,
        clientCmdId: cid!,
      }),
    });
    expect(asyncOutcome).toBe('resent_ok');
    expect(asyncSpy).not.toHaveBeenCalled();
    expect(asyncPrompts[0]).toMatchObject({ status: 'sent', acquireControl: true, expectedTurnId: undefined, turnId: undefined });
    expect(hasPendingAsyncStart({ runnerId: 'pc', hubSessionId: 'hub-edge-202', executionState: 'idle' }, asyncPrompts)).toBe(true);

    // 3. Navigation away (canRefreshActiveHistory === false): updates session without touching controlPhase
    const navHarness = makeCallbacksHarness({ prompt: sameTurnSteer, canRefresh: false });
    navHarness.callbacks.onResentAccepted('turn-nav', true);
    expect(navHarness.setControlPhase).not.toHaveBeenCalled();
    expect(navHarness.getSession()).toMatchObject({ controlConnected: true, currentTurnId: 'turn-nav' });

    // 4. Active 'interrupting' phase preservation: keeps 'interrupting' intact
    const intHarness = makeCallbacksHarness({ prompt: sameTurnSteer, initialPhase: 'interrupting' });
    intHarness.callbacks.onResentAccepted('turn-int', true);
    expect(intHarness.getPhase()).toBe('interrupting');
    expect(intHarness.getSession()).toMatchObject({ controlConnected: true, currentTurnId: 'turn-int' });

    // 5. Thrown dispatch recovery: preserves steerFields in catch and triggers applyTurnStartFallback on second retry
    const throwSteer: OptimisticRemotePrompt = {
      ...sameTurnSteer,
      id: 'opt-edge-throw',
      hubSessionId: 'hub-edge-throw',
      clientCmdId: 'cmd-edge-throw',
    };
    let throwPrompts = [throwSteer];
    const firstThrow = await executeUnknownOutcomeRetry({
      prompt: throwSteer,
      currentHostGeneration: 'gen-1',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { throwPrompts = u(throwPrompts); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 7, commands: [] } }),
      dispatchCommand: async () => { throw new Error('network reset'); },
    });
    expect(firstThrow).toBe('resent_failed');
    expect(throwPrompts[0]).toMatchObject({
      status: 'failed',
      acquireControl: true,
      expectedTurnId: undefined,
      retryCommand: { hostGeneration: 'gen-1', command: expect.objectContaining({ acquire_control: true }) },
    });
    expect(throwPrompts[0]?.retryCommand?.command.expected_turn_id).toBeUndefined();

    // Second retry after thrown dispatch succeeds and updates controlConnected + controlPhase
    const recoverHarness = makeCallbacksHarness({ prompt: throwPrompts[0]! });
    const secondRetry = await executeUnknownOutcomeRetry({
      prompt: throwPrompts[0]!,
      currentHostGeneration: 'gen-1',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { throwPrompts = u(throwPrompts); },
      refreshActiveHistory: async () => {},
      onResentAccepted: recoverHarness.callbacks.onResentAccepted,
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 8, commands: [] } }),
      dispatchCommand: async (_r, _h, _g, _c, cid) => ({
        ok: true,
        status: 200,
        data: { receipt: { client_cmd_id: cid, status: 'accepted', result: { turn: { id: 'turn-recovered' } } } },
        outcome: 'executed' as const,
        clientCmdId: cid!,
      }),
    });
    expect(secondRetry).toBe('resent_ok');
    expect(recoverHarness.getPhase()).toBe('controlled');
    expect(recoverHarness.getSession()).toMatchObject({ controlConnected: true, currentTurnId: 'turn-recovered' });
  });
});
