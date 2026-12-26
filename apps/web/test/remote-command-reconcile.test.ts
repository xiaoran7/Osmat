import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  applyDispatchOutcomeToOptimisticPrompt,
  canInterruptAfterStart,
  executeUnknownOutcomeRetry,
  isUnknownOutcomeError,
  promptWithReceipt,
} from '../src/lib/remoteCommandRetry';
import { applyPromptReceipt, type OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { makeRemoteTestSession } from './helpers/agentHubActionsHarness';

describe('Remote v3 reconciliation behavioral probes (N=20)', () => {
  afterEach(() => {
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
});
