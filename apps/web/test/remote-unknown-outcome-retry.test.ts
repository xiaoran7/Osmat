import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchRemoteCommand, fetchRemoteSessionDetail, formatRemoteErrorCode } from '../src/lib/agenthubRemoteClient';
import {
  executeUnknownOutcomeRetry,
  isUnknownOutcomeError,
  resolveRemoteCommandRetryStatus,
} from '../src/lib/remoteCommandRetry';
import { applyPromptReceipt, type OptimisticRemotePrompt } from '../src/state/agentHubFsm';

describe('executeUnknownOutcomeRetry idempotency and terminal_failure ID rotation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('preserves unknown-outcome state on detail_unavailable + 503 runner_offline, surfaces error toast, and reconciles without duplicate execution on recovery', async () => {
    const command = { action: 'send_prompt', text: '继续执行任务', acquire_control: true };
    const initialPrompt: OptimisticRemotePrompt = {
      id: 'opt_offline_1',
      runnerId: 'pc',
      hubSessionId: 'hub_1',
      text: '继续执行任务',
      clientCmdId: 'cmd_orig_1',
      createdAt: 100,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      errorMessage: '未收到工作站回执，请核对会话。重试将沿用原指令。',
      retryCommand: { hostGeneration: 'g1', command },
    };

    let prompts = [initialPrompt];
    const toasts: string[] = [];
    const postedCmdIds: string[] = [];
    let runnerOnline = false;

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { client_cmd_id: string };
        postedCmdIds.push(body.client_cmd_id);
        return Response.json({ error: 'runner_offline', message: '工作站已离线' }, { status: 503 });
      }
      if (!runnerOnline) {
        return Response.json({ error: 'gateway_timeout' }, { status: 504 });
      }
      return Response.json({
        binding: {
          hub_session_id: 'hub_1',
          workspace_path: '/repo',
          execution_state: 'running',
          control_connected: true,
          current_turn_id: 'turn_committed_1',
        },
        cursor: 15,
        commands: [{
          command: { client_cmd_id: 'cmd_orig_1', hub_session_id: 'hub_1', host_generation: 'g1', command },
          receipt: { client_cmd_id: 'cmd_orig_1', status: 'accepted', result: { turn: { id: 'turn_committed_1' } } },
        }],
      });
    }));

    // Retry #1 while runner is offline: detail fails (detail_unavailable) + POST gets 503 runner_offline
    const firstOutcome = await executeUnknownOutcomeRetry({
      prompt: prompts[0]!,
      currentHostGeneration: 'g2',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { prompts = u(prompts); },
      refreshActiveHistory: async () => {},
      onToast: (msg) => toasts.push(msg),
      fetchDetail: fetchRemoteSessionDetail,
      dispatchCommand: dispatchRemoteCommand,
    });

    const expectedOfflineMsg = formatRemoteErrorCode('runner_offline');
    expect(firstOutcome).toBe('resent_failed');
    expect(postedCmdIds).toEqual(['cmd_orig_1']);
    expect(toasts).toEqual([expectedOfflineMsg]);
    expect(isUnknownOutcomeError(prompts[0]?.errorCode)).toBe(true);
    expect(prompts[0]).toMatchObject({
      status: 'failed',
      clientCmdId: 'cmd_orig_1',
      errorCode: 'command_outcome_unknown',
      errorMessage: expectedOfflineMsg,
      retryCommand: { hostGeneration: 'g2', command },
    });

    // Retry #2 once runner returns: retryOptimisticPrompt routes back here because isUnknownOutcomeError is true
    runnerOnline = true;
    const onReconciled = vi.fn();
    const secondOutcome = await executeUnknownOutcomeRetry({
      prompt: prompts[0]!,
      currentHostGeneration: 'g2',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { prompts = u(prompts); },
      refreshActiveHistory: async () => {},
      onReconciled,
      fetchDetail: fetchRemoteSessionDetail,
      dispatchCommand: dispatchRemoteCommand,
    });

    expect(secondOutcome).toBe('reconciled');
    expect(postedCmdIds).toEqual(['cmd_orig_1']); // Zero duplicate POST writes on recovery
    expect(onReconciled).toHaveBeenCalledWith('turn_committed_1', expect.objectContaining({ hub_session_id: 'hub_1' }));
    expect(prompts[0]).toMatchObject({
      status: 'sent',
      clientCmdId: 'cmd_orig_1',
      turnId: 'turn_committed_1',
      errorCode: undefined,
      retryCommand: undefined,
    });
  });

  it('preserves unknown-outcome state on indeterminate detail + network_offline, but clears it when runner returns a terminal receipt', async () => {
    const command = { action: 'send_prompt', text: '不确定回执重试', acquire_control: true };
    const makePrompt = (): OptimisticRemotePrompt => ({
      id: 'opt_ind_1',
      runnerId: 'pc',
      hubSessionId: 'hub_ind',
      text: '不确定回执重试',
      clientCmdId: 'cmd_ind_1',
      createdAt: 100,
      status: 'failed',
      errorCode: 'indeterminate',
      retryCommand: { hostGeneration: 'g1', command },
    });

    const indeterminateDetail = async () => ({
      ok: true as const,
      status: 200,
      data: {
        binding: null,
        cursor: 5,
        commands: [{
          command: { client_cmd_id: 'cmd_ind_1', hub_session_id: 'hub_ind', host_generation: 'g1', command },
          receipt: { client_cmd_id: 'cmd_ind_1', status: 'indeterminate', code: 'previous_execution_unconfirmed' },
        }],
      },
    });

    // Pre-delivery network_offline without runner receipt must preserve indeterminate state
    let offlinePrompts = [makePrompt()];
    const offlineToasts: string[] = [];
    const offlineOutcome = await executeUnknownOutcomeRetry({
      prompt: offlinePrompts[0]!,
      currentHostGeneration: 'g1',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { offlinePrompts = u(offlinePrompts); },
      refreshActiveHistory: async () => {},
      onToast: (msg) => offlineToasts.push(msg),
      fetchDetail: indeterminateDetail,
      dispatchCommand: async () => ({
        ok: false,
        status: 0,
        data: null,
        errorCode: 'network_offline',
        errorMessage: '网络已离线，请检查网络连接',
        outcome: 'not_delivered' as const,
        clientCmdId: 'cmd_ind_1',
      }),
    });

    expect(offlineOutcome).toBe('resent_failed');
    expect(offlineToasts).toEqual(['网络已离线，请检查网络连接']);
    expect(offlinePrompts[0]).toMatchObject({
      status: 'failed',
      clientCmdId: 'cmd_ind_1',
      errorCode: 'indeterminate',
      retryCommand: { hostGeneration: 'g1', command },
    });

    // Runner terminal rejected receipt for the same clientCmdId clears unknown-outcome state
    let terminalPrompts = [makePrompt()];
    const terminalOutcome = await executeUnknownOutcomeRetry({
      prompt: terminalPrompts[0]!,
      currentHostGeneration: 'g1',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { terminalPrompts = u(terminalPrompts); },
      refreshActiveHistory: async () => {},
      fetchDetail: indeterminateDetail,
      dispatchCommand: async () => ({
        ok: false,
        status: 200,
        data: { receipt: { client_cmd_id: 'cmd_ind_1', status: 'rejected', code: 'turn_changed' } },
        errorCode: 'turn_changed',
        errorMessage: '当前回合已变更',
        outcome: 'failed' as const,
        clientCmdId: 'cmd_ind_1',
      }),
    });

    expect(terminalOutcome).toBe('resent_failed');
    expect(terminalPrompts[0]).toMatchObject({
      status: 'failed',
      clientCmdId: 'cmd_ind_1',
      errorCode: 'turn_changed',
      retryCommand: undefined,
    });
  });

  it('preserves unknown-outcome state on not_found (truncated 200-command detail history) + 503 runner_offline until a same-ID terminal receipt or recovery arrives', async () => {
    const command = { action: 'send_prompt', text: '截断历史后重试', acquire_control: true };
    const truncatedHistory = Array.from({ length: 200 }, (_, idx) => ({
      command: {
        client_cmd_id: `cmd_recent_${idx}`,
        hub_session_id: 'hub_trunc',
        host_generation: 'g1',
        command: { action: 'send_prompt', text: `recent ${idx}` },
      },
      receipt: { client_cmd_id: `cmd_recent_${idx}`, status: 'succeeded' },
    }));
    expect(resolveRemoteCommandRetryStatus({ commands: truncatedHistory }, 'cmd_orig_truncated', 'hub_trunc')).toEqual({
      action: 'resend',
      reason: 'not_found',
    });

    const makePrompt = (id: string): OptimisticRemotePrompt => ({
      id,
      runnerId: 'pc',
      hubSessionId: 'hub_trunc',
      text: '截断历史后重试',
      clientCmdId: 'cmd_orig_truncated',
      createdAt: 100,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      errorMessage: '未收到工作站回执，请核对会话。重试将沿用原指令。',
      retryCommand: { hostGeneration: 'g1', command },
    });

    let prompts = [makePrompt('opt_trunc_1')];
    const toasts: string[] = [];
    const postedCmdIds: string[] = [];
    let runnerOnline = false;

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { client_cmd_id: string };
        postedCmdIds.push(body.client_cmd_id);
        if (!runnerOnline) {
          return Response.json({ error: 'runner_offline', message: '工作站已离线' }, { status: 503 });
        }
        return Response.json({
          receipt: {
            client_cmd_id: body.client_cmd_id,
            status: 'accepted',
            result: { turn: { id: 'turn_trunc_dedup' } },
          },
        });
      }
      return Response.json({ binding: null, cursor: 250, commands: truncatedHistory });
    }));

    // Retry #1: detail succeeds with 200 newer commands (not_found), POST gets 503 runner_offline without terminal receipt
    const firstOutcome = await executeUnknownOutcomeRetry({
      prompt: prompts[0]!,
      currentHostGeneration: 'g2',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { prompts = u(prompts); },
      refreshActiveHistory: async () => {},
      onToast: (msg) => toasts.push(msg),
      fetchDetail: fetchRemoteSessionDetail,
      dispatchCommand: dispatchRemoteCommand,
    });

    const expectedOfflineMsg = formatRemoteErrorCode('runner_offline');
    expect(firstOutcome).toBe('resent_failed');
    expect(postedCmdIds).toEqual(['cmd_orig_truncated']);
    expect(toasts).toEqual([expectedOfflineMsg]);
    expect(isUnknownOutcomeError(prompts[0]?.errorCode)).toBe(true);
    expect(prompts[0]).toMatchObject({
      status: 'failed',
      clientCmdId: 'cmd_orig_truncated',
      errorCode: 'command_outcome_unknown',
      errorMessage: expectedOfflineMsg,
      retryCommand: { hostGeneration: 'g2', command },
    });

    // Retry #2 after runner recovers: still routes through unknown-outcome retry with the original clientCmdId
    runnerOnline = true;
    const secondOutcome = await executeUnknownOutcomeRetry({
      prompt: prompts[0]!,
      currentHostGeneration: 'g2',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { prompts = u(prompts); },
      refreshActiveHistory: async () => {},
      fetchDetail: fetchRemoteSessionDetail,
      dispatchCommand: dispatchRemoteCommand,
    });

    expect(secondOutcome).toBe('resent_ok');
    expect(postedCmdIds).toEqual(['cmd_orig_truncated', 'cmd_orig_truncated']);
    expect(prompts[0]).toMatchObject({
      status: 'sent',
      clientCmdId: 'cmd_orig_truncated',
      turnId: 'turn_trunc_dedup',
      errorCode: undefined,
      retryCommand: undefined,
    });

    // Same-ID terminal receipt on a not_found resend clears unknown-outcome state
    let terminalPrompts = [makePrompt('opt_trunc_term')];
    const terminalOutcome = await executeUnknownOutcomeRetry({
      prompt: terminalPrompts[0]!,
      currentHostGeneration: 'g2',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { terminalPrompts = u(terminalPrompts); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({
        ok: true,
        status: 200,
        data: { binding: null, cursor: 250, commands: truncatedHistory },
      }),
      dispatchCommand: async () => ({
        ok: false,
        status: 200,
        data: { receipt: { client_cmd_id: 'cmd_orig_truncated', status: 'rejected', code: 'turn_changed' } },
        errorCode: 'turn_changed',
        errorMessage: '当前回合已变更',
        outcome: 'failed' as const,
        clientCmdId: 'cmd_orig_truncated',
      }),
    });

    expect(terminalOutcome).toBe('resent_failed');
    expect(isUnknownOutcomeError(terminalPrompts[0]?.errorCode)).toBe(false);
    expect(terminalPrompts[0]).toMatchObject({
      status: 'failed',
      clientCmdId: 'cmd_orig_truncated',
      errorCode: 'turn_changed',
      retryCommand: undefined,
    });
  });

  it('mints a fresh clientCmdId on terminal_failure (rejected and failed receipts), syncs sending state for live receipts, and avoids command_id_conflict across hostGeneration rotation', async () => {
    for (const receiptStatus of ['rejected', 'failed'] as const) {
      const command = { action: 'send_prompt', text: `终端失败重试-${receiptStatus}`, acquire_control: true };
      const initialPrompt: OptimisticRemotePrompt = {
        id: `opt_term_${receiptStatus}`,
        runnerId: 'pc',
        hubSessionId: 'hub_term',
        text: `终端失败重试-${receiptStatus}`,
        clientCmdId: `cmd_old_${receiptStatus}`,
        createdAt: 100,
        status: 'failed',
        errorCode: 'command_outcome_unknown',
        retryCommand: { hostGeneration: 'g1', command },
      };

      let prompts = [initialPrompt];
      const dispatched: Array<{ hostGen: string | null; clientCmdId?: string }> = [];
      let sendingCmdIdObserved: string | undefined;

      const outcome = await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'g2',
        inFlightIds: new Set(),
        setOptimisticPrompts: (u) => { prompts = u(prompts); },
        refreshActiveHistory: async () => {},
        makeCmdId: () => `cmd_fresh_${receiptStatus}`,
        fetchDetail: async () => ({
          ok: true,
          status: 200,
          data: {
            binding: null,
            cursor: 20,
            commands: [{
              command: { client_cmd_id: `cmd_old_${receiptStatus}`, hub_session_id: 'hub_term', host_generation: 'g1', command },
              receipt: { client_cmd_id: `cmd_old_${receiptStatus}`, status: receiptStatus, code: 'turn_changed' },
            }],
          },
        }),
        dispatchCommand: async (_runnerId, _hubSessionId, hostGen, _cmd, clientCmdId) => {
          sendingCmdIdObserved = prompts[0]?.clientCmdId;
          dispatched.push({ hostGen, clientCmdId });
          // Verify an in-flight SSE receipt for the new ID matches the sending prompt
          const afterOldReceipt = applyPromptReceipt(prompts, 'pc', {
            client_cmd_id: `cmd_old_${receiptStatus}`,
            status: 'rejected',
            code: 'turn_changed',
          });
          expect(afterOldReceipt).toBe(prompts);
          return {
            ok: true,
            status: 200,
            data: { receipt: { client_cmd_id: clientCmdId, status: 'accepted', result: { turn: { id: `turn_new_${receiptStatus}` } } } },
            outcome: 'executed' as const,
            clientCmdId: clientCmdId ?? '',
          };
        },
      });

      expect(outcome).toBe('resent_ok');
      expect(sendingCmdIdObserved).toBe(`cmd_fresh_${receiptStatus}`);
      expect(dispatched).toEqual([{ hostGen: 'g2', clientCmdId: `cmd_fresh_${receiptStatus}` }]);
      expect(prompts[0]).toMatchObject({
        status: 'sent',
        clientCmdId: `cmd_fresh_${receiptStatus}`,
        turnId: `turn_new_${receiptStatus}`,
        retryCommand: undefined,
      });
    }
  });

  it('retains the newly minted clientCmdId and retryCommand when a terminal_failure resend hits an unknown-outcome error or throws', async () => {
    const command = { action: 'send_prompt', text: '新ID超时后对账', acquire_control: true };
    const makePrompt = (id: string): OptimisticRemotePrompt => ({
      id,
      runnerId: 'pc',
      hubSessionId: 'hub_rot',
      text: '新ID超时后对账',
      clientCmdId: 'cmd_old_rejected',
      createdAt: 100,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'g1', command },
    });

    const terminalDetail = {
      ok: true as const,
      status: 200,
      data: {
        binding: null,
        cursor: 30,
        commands: [{
          command: { client_cmd_id: 'cmd_old_rejected', hub_session_id: 'hub_rot', host_generation: 'g1', command },
          receipt: { client_cmd_id: 'cmd_old_rejected', status: 'rejected', code: 'turn_changed' },
        }],
      },
    };

    // Case 1: rotated resend returns command_outcome_unknown, next retry reconciles by the new ID
    let promptsUnknown = [makePrompt('opt_rot_unknown')];
    let step = 0;
    const seenDispatchedIds: string[] = [];
    const firstUnknown = await executeUnknownOutcomeRetry({
      prompt: promptsUnknown[0]!,
      currentHostGeneration: 'g2',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { promptsUnknown = u(promptsUnknown); },
      refreshActiveHistory: async () => {},
      makeCmdId: () => 'cmd_new_1',
      fetchDetail: async () => terminalDetail,
      dispatchCommand: async (_r, _h, _g, _c, clientCmdId) => {
        step += 1;
        seenDispatchedIds.push(clientCmdId ?? '');
        return {
          ok: false,
          status: 504,
          data: null,
          errorCode: 'command_outcome_unknown',
          errorMessage: '未收到工作站回执，请核对会话。重试将沿用原指令。',
          outcome: 'indeterminate' as const,
          clientCmdId: clientCmdId ?? '',
        };
      },
    });

    expect(firstUnknown).toBe('resent_failed');
    expect(seenDispatchedIds).toEqual(['cmd_new_1']);
    expect(promptsUnknown[0]).toMatchObject({
      status: 'failed',
      clientCmdId: 'cmd_new_1',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'g2', command },
    });

    // Next retry checks detail for cmd_new_1 and reconciles without re-dispatching
    const reconciled = await executeUnknownOutcomeRetry({
      prompt: promptsUnknown[0]!,
      currentHostGeneration: 'g2',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { promptsUnknown = u(promptsUnknown); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({
        ok: true,
        status: 200,
        data: {
          binding: null,
          cursor: 31,
          commands: [{
            command: { client_cmd_id: 'cmd_new_1', hub_session_id: 'hub_rot', host_generation: 'g2', command },
            receipt: { client_cmd_id: 'cmd_new_1', status: 'succeeded', result: { turn: { id: 'turn_rot_ok' } } },
          }],
        },
      }),
      dispatchCommand: async () => {
        step += 1;
        throw new Error('should not dispatch when reconciled');
      },
    });
    expect(reconciled).toBe('reconciled');
    expect(step).toBe(1);
    expect(promptsUnknown[0]).toMatchObject({
      status: 'sent',
      clientCmdId: 'cmd_new_1',
      turnId: 'turn_rot_ok',
    });

    // Case 2: rotated resend throws mid-flight -> catch preserves new clientCmdId, unknown errorCode, and retryCommand
    let promptsThrow = [makePrompt('opt_rot_throw')];
    const thrownOutcome = await executeUnknownOutcomeRetry({
      prompt: promptsThrow[0]!,
      currentHostGeneration: 'g2',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { promptsThrow = u(promptsThrow); },
      refreshActiveHistory: async () => {},
      makeCmdId: () => 'cmd_new_throw',
      fetchDetail: async () => terminalDetail,
      dispatchCommand: async () => { throw new Error('socket reset'); },
    });
    expect(thrownOutcome).toBe('resent_failed');
    expect(promptsThrow[0]).toMatchObject({
      status: 'failed',
      clientCmdId: 'cmd_new_throw',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'g2', command },
    });
  });

  it('still rotates clientCmdId and converges when an in-flight SSE failure receipt for the old ID arrives during fetchDetail, while never overwriting an already-sent prompt', async () => {
    const command = { action: 'send_prompt', text: '在途SSE竞态重试', acquire_control: true };

    // Case 1: SSE delivers terminal rejected receipt for cmd_old_1 while fetchDetail is in flight
    let prompts: OptimisticRemotePrompt[] = [{
      id: 'opt_sse_race_1',
      runnerId: 'pc',
      hubSessionId: 'hub_race',
      text: '在途SSE竞态重试',
      clientCmdId: 'cmd_old_1',
      createdAt: 100,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      errorMessage: '未收到工作站回执，请核对会话。重试将沿用原指令。',
      retryCommand: { hostGeneration: 'g1', command },
    }];
    let observedBeforeDispatch: OptimisticRemotePrompt | undefined;

    const outcome = await executeUnknownOutcomeRetry({
      prompt: prompts[0]!,
      currentHostGeneration: 'g2',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { prompts = u(prompts); },
      refreshActiveHistory: async () => {},
      makeCmdId: () => 'cmd_new_2',
      fetchDetail: async () => {
        // Simulate SSE delivering old cmd_old_1 terminal failure while detail request is in flight
        prompts = applyPromptReceipt(prompts, 'pc', {
          client_cmd_id: 'cmd_old_1',
          status: 'rejected',
          code: 'turn_changed',
          message: '旧回合已变更',
        });
        expect(prompts[0]?.status).toBe('failed');
        expect(prompts[0]?.errorCode).toBe('turn_changed');
        return {
          ok: true,
          status: 200,
          data: {
            binding: null,
            cursor: 40,
            commands: [{
              command: { client_cmd_id: 'cmd_old_1', hub_session_id: 'hub_race', host_generation: 'g1', command },
              receipt: { client_cmd_id: 'cmd_old_1', status: 'rejected', code: 'turn_changed' },
            }],
          },
        };
      },
      dispatchCommand: async (_r, _h, _g, _c, clientCmdId) => {
        observedBeforeDispatch = prompts[0];
        return {
          ok: true,
          status: 200,
          data: { receipt: { client_cmd_id: clientCmdId, status: 'accepted', result: { turn: { id: 'turn_race_ok' } } } },
          outcome: 'executed' as const,
          clientCmdId: clientCmdId ?? '',
        };
      },
    });

    expect(outcome).toBe('resent_ok');
    expect(observedBeforeDispatch).toMatchObject({
      status: 'sending',
      clientCmdId: 'cmd_new_2',
      errorCode: undefined,
      errorMessage: undefined,
    });
    expect(prompts[0]).toMatchObject({
      status: 'sent',
      clientCmdId: 'cmd_new_2',
      turnId: 'turn_race_ok',
      errorCode: undefined,
      errorMessage: undefined,
      retryCommand: undefined,
    });

    // Case 2: Prompt already converged to sent before terminal_failure rotation -> status !== 'sent' guard preserves sent state and cmd ID
    let sentPrompts: OptimisticRemotePrompt[] = [{
      id: 'opt_sse_sent_1',
      runnerId: 'pc',
      hubSessionId: 'hub_race',
      text: '在途SSE已受理',
      clientCmdId: 'cmd_old_sent',
      createdAt: 101,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'g1', command },
    }];

    await executeUnknownOutcomeRetry({
      prompt: sentPrompts[0]!,
      currentHostGeneration: 'g2',
      inFlightIds: new Set(),
      setOptimisticPrompts: (u) => { sentPrompts = u(sentPrompts); },
      refreshActiveHistory: async () => {},
      makeCmdId: () => 'cmd_should_not_overwrite_sent',
      fetchDetail: async () => {
        sentPrompts = applyPromptReceipt(sentPrompts, 'pc', {
          client_cmd_id: 'cmd_old_sent',
          status: 'accepted',
          result: { turn: { id: 'turn_already_sent' } },
        });
        expect(sentPrompts[0]?.status).toBe('sent');
        return {
          ok: true,
          status: 200,
          data: {
            binding: null,
            cursor: 41,
            commands: [{
              command: { client_cmd_id: 'cmd_old_sent', hub_session_id: 'hub_race', host_generation: 'g1', command },
              receipt: { client_cmd_id: 'cmd_old_sent', status: 'rejected', code: 'turn_changed' },
            }],
          },
        };
      },
      dispatchCommand: async () => {
        expect(sentPrompts[0]).toMatchObject({ status: 'sent', clientCmdId: 'cmd_old_sent' });
        return {
          ok: false,
          status: 503,
          data: null,
          errorCode: 'runner_offline',
          errorMessage: '工作站已离线',
          outcome: 'not_delivered' as const,
          clientCmdId: 'cmd_should_not_overwrite_sent',
        };
      },
    });

    expect(sentPrompts[0]).toMatchObject({
      status: 'sent',
      clientCmdId: 'cmd_old_sent',
      turnId: 'turn_already_sent',
      errorCode: undefined,
    });
  });

  it('maintains 0/20 duplicates on detail_unavailable + 503 runner_offline and 0/20 consumed-ID reuse on terminal_failure', async () => {
    const N = 20;
    let duplicates = 0;
    let dropsA = 0;
    let consumedReuse = 0;
    let dropsB = 0;

    for (let i = 0; i < N; i += 1) {
      const origCmdId = `cmd_loop_a_${i}`;
      const command = { action: 'send_prompt', text: `batch a ${i}`, acquire_control: true };
      let prompts: OptimisticRemotePrompt[] = [{
        id: `opt_loop_a_${i}`,
        runnerId: 'pc',
        hubSessionId: 'hub_a',
        text: `batch a ${i}`,
        clientCmdId: origCmdId,
        createdAt: i,
        status: 'failed',
        errorCode: 'command_outcome_unknown',
        retryCommand: { hostGeneration: 'g1', command },
      }];
      let online = false;
      let executed = 1;

      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { client_cmd_id: string };
          if (!online) return Response.json({ error: 'runner_offline' }, { status: 503 });
          if (body.client_cmd_id !== origCmdId) executed += 1;
          return Response.json({ receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: `t_${i}` } } } });
        }
        if (!online) return Response.json({ error: 'gateway_timeout' }, { status: 504 });
        return Response.json({
          binding: null,
          cursor: 10,
          commands: [{
            command: { client_cmd_id: origCmdId, hub_session_id: 'hub_a', host_generation: 'g1', command },
            receipt: { client_cmd_id: origCmdId, status: 'succeeded', result: { turn: { id: `t_${i}` } } },
          }],
        });
      }));

      await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'g1',
        inFlightIds: new Set(),
        setOptimisticPrompts: (u) => { prompts = u(prompts); },
        refreshActiveHistory: async () => {},
        fetchDetail: fetchRemoteSessionDetail,
        dispatchCommand: dispatchRemoteCommand,
      });

      online = true;
      expect(isUnknownOutcomeError(prompts[0]?.errorCode)).toBe(true);
      await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'g1',
        inFlightIds: new Set(),
        setOptimisticPrompts: (u) => { prompts = u(prompts); },
        refreshActiveHistory: async () => {},
        fetchDetail: fetchRemoteSessionDetail,
        dispatchCommand: dispatchRemoteCommand,
      });

      if (executed > 1) duplicates += 1;
      if (prompts[0]?.status !== 'sent') dropsA += 1;
    }

    for (let i = 0; i < N; i += 1) {
      const oldId = `cmd_loop_b_${i}`;
      const command = { action: 'send_prompt', text: `batch b ${i}`, acquire_control: true };
      let prompts: OptimisticRemotePrompt[] = [{
        id: `opt_loop_b_${i}`,
        runnerId: 'pc',
        hubSessionId: 'hub_b',
        text: `batch b ${i}`,
        clientCmdId: oldId,
        createdAt: i,
        status: 'failed',
        errorCode: 'command_outcome_unknown',
        retryCommand: { hostGeneration: 'g1', command },
      }];

      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { client_cmd_id: string };
          if (body.client_cmd_id === oldId) {
            consumedReuse += 1;
            return Response.json({ receipt: { client_cmd_id: oldId, status: 'rejected', code: 'command_id_conflict' } });
          }
          return Response.json({ receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: `tb_${i}` } } } });
        }
        return Response.json({
          binding: null,
          cursor: 20,
          commands: [{
            command: { client_cmd_id: oldId, hub_session_id: 'hub_b', host_generation: 'g1', command },
            receipt: { client_cmd_id: oldId, status: 'rejected', code: 'turn_changed' },
          }],
        });
      }));

      await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'g2',
        inFlightIds: new Set(),
        setOptimisticPrompts: (u) => { prompts = u(prompts); },
        refreshActiveHistory: async () => {},
        fetchDetail: fetchRemoteSessionDetail,
        dispatchCommand: dispatchRemoteCommand,
      });

      if (prompts[0]?.status !== 'sent') dropsB += 1;
      expect(prompts[0]?.clientCmdId).not.toBe(oldId);
    }

    expect(duplicates).toBe(0);
    expect(dropsA).toBe(0);
    expect(consumedReuse).toBe(0);
    expect(dropsB).toBe(0);
  });
});
