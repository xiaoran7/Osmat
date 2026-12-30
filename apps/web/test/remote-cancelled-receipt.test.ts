import { describe, expect, it, vi } from 'vitest';
import { formatRemoteErrorCode, type RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import {
  canInterruptAfterStart,
  classifyRemoteCommandResult,
  executeUnknownOutcomeRetry,
  getOrCreateApprovalCmdId,
  isTerminalFailureReceiptStatus,
  promptWithReceipt,
  resolveRemoteCommandRetryStatus,
  settleApprovalDispatch,
} from '../src/lib/remoteCommandRetry';
import type { OptimisticRemotePrompt } from '../src/state/agentHubFsm';

const CANCELLED_VARIANTS = ['cancelled', 'canceled', 'CANCELLED', 'Canceled', '  cancelled  '] as const;

function makePrompt(overrides: Partial<OptimisticRemotePrompt> = {}): OptimisticRemotePrompt {
  return {
    id: 'opt_1',
    runnerId: 'runner_1',
    hubSessionId: 'hub_1',
    text: 'run check',
    clientCmdId: 'cmd_orig',
    createdAt: 1_000,
    status: 'sending',
    retryCommand: {
      hostGeneration: 'gen_1',
      command: { action: 'send_prompt', text: 'run check', acquire_control: true },
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner_1',
    hubSessionId: 'hub_1',
    workspacePath: '/repo',
    title: 'Test session',
    provider: 'codex',
    controlConnected: true,
    executionState: 'running',
    currentTurnId: 'turn_live',
    hostGeneration: 'gen_1',
    ...overrides,
  } as RemoteSessionInfo;
}

describe('isTerminalFailureReceiptStatus & error formatting', () => {
  it('matches failed, rejected, cancelled, and canceled case-insensitively', () => {
    for (const status of ['failed', 'FAILED', 'rejected', 'Rejected', ...CANCELLED_VARIANTS]) {
      expect(isTerminalFailureReceiptStatus(status)).toBe(true);
    }
    for (const status of ['accepted', 'running', 'succeeded', 'indeterminate', '', '   ', undefined]) {
      expect(isTerminalFailureReceiptStatus(status)).toBe(false);
    }
  });

  it('formats command_cancelled into a clear Chinese message', () => {
    const msg = formatRemoteErrorCode('command_cancelled');
    expect(msg).toContain('取消');
    expect(msg).not.toBe('command_cancelled');
  });
});

describe('promptWithReceipt cancelled receipt handling', () => {
  it('transitions sending and turnless sent prompts to failed with command_cancelled default', () => {
    for (const status of CANCELLED_VARIANTS) {
      for (const initialStatus of ['sending', 'sent'] as const) {
        const prompt = makePrompt({ status: initialStatus, turnId: undefined });
        const next = promptWithReceipt(prompt, { status });
        expect(next.status).toBe('failed');
        expect(next.errorCode).toBe('command_cancelled');
        expect(next.retryCommand).toBeUndefined();
        expect(next.errorMessage).toBe(formatRemoteErrorCode('command_cancelled'));
      }
    }
  });

  it('preserves explicit receipt.code when present on cancelled receipts', () => {
    const next = promptWithReceipt(makePrompt(), { status: 'canceled', code: 'user_aborted' });
    expect(next.status).toBe('failed');
    expect(next.errorCode).toBe('user_aborted');
    expect(next.retryCommand).toBeUndefined();
  });

  it('never overwrites a sent prompt already bound to a turnId', () => {
    for (const status of CANCELLED_VARIANTS) {
      const boundPrompt = makePrompt({ status: 'sent', turnId: 'turn_confirmed', retryCommand: undefined });
      const next = promptWithReceipt(boundPrompt, { status });
      expect(next).toBe(boundPrompt);
    }
  });
});

describe('resolveRemoteCommandRetryStatus cancelled receipt handling', () => {
  it('returns terminal_failure with normalized status cancelled and default errorCode command_cancelled', () => {
    for (const status of CANCELLED_VARIANTS) {
      const decision = resolveRemoteCommandRetryStatus(
        {
          commands: [
            {
              command: { client_cmd_id: 'cmd_orig', hub_session_id: 'hub_1' },
              receipt: { status },
            } as any,
          ],
        },
        'cmd_orig',
        'hub_1',
      );
      expect(decision).toEqual({
        action: 'resend',
        reason: 'terminal_failure',
        status: 'cancelled',
        errorCode: 'command_cancelled',
      });
    }
  });

  it('preserves explicit receipt.code and turnId commit precedence', () => {
    const withCode = resolveRemoteCommandRetryStatus(
      {
        commands: [
          {
            command: { client_cmd_id: 'cmd_orig', hub_session_id: 'hub_1' },
            receipt: { status: 'canceled', code: 'runner_shutdown' },
          } as any,
        ],
      },
      'cmd_orig',
      'hub_1',
    );
    expect(withCode).toEqual({
      action: 'resend',
      reason: 'terminal_failure',
      status: 'cancelled',
      errorCode: 'runner_shutdown',
    });

    const withTurn = resolveRemoteCommandRetryStatus(
      {
        commands: [
          {
            command: { client_cmd_id: 'cmd_orig', hub_session_id: 'hub_1' },
            receipt: { status: 'cancelled', result: { turn: { id: 'turn_committed' } } },
          } as any,
        ],
      },
      'cmd_orig',
      'hub_1',
    );
    expect(withTurn).toEqual({
      action: 'reconcile',
      reason: 'committed',
      status: 'cancelled',
      turnId: 'turn_committed',
    });
  });
});

describe('executeUnknownOutcomeRetry cancelled receipt handling', () => {
  it('mints a fresh clientCmdId when detail reports prior command as cancelled or canceled', async () => {
    for (const status of CANCELLED_VARIANTS) {
      let prompts = [makePrompt({ status: 'failed', errorCode: 'command_outcome_unknown' })];
      const dispatchCommand = vi.fn(async (_r, _h, _g, _c, clientCmdId) => ({
        ok: true,
        status: 200,
        data: { receipt: { status: 'accepted', result: { turn: { id: 'turn_new' } } } },
        outcome: 'executed' as const,
        clientCmdId: clientCmdId ?? '',
      }));

      const outcome = await executeUnknownOutcomeRetry({
        prompt: prompts[0],
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => {
          prompts = updater(prompts);
        },
        refreshActiveHistory: vi.fn(async () => {}),
        fetchDetail: vi.fn(async () => ({
          ok: true,
          status: 200,
          data: {
            commands: [
              {
                command: { client_cmd_id: 'cmd_orig', hub_session_id: 'hub_1' },
                receipt: { status },
              },
            ],
          },
        })) as any,
        dispatchCommand: dispatchCommand as any,
        makeCmdId: () => 'cmd_fresh_1',
      });

      expect(outcome).toBe('resent_ok');
      expect(dispatchCommand).toHaveBeenCalledTimes(1);
      expect(dispatchCommand.mock.calls[0][4]).toBe('cmd_fresh_1');
      expect(prompts[0].clientCmdId).toBe('cmd_fresh_1');
      expect(prompts[0].status).toBe('sent');
      expect(prompts[0].turnId).toBe('turn_new');
    }
  });

  it('clears preserveUnknownOutcome when retry dispatch returns a terminal cancelled/canceled receipt', async () => {
    for (const status of CANCELLED_VARIANTS) {
      let prompts = [makePrompt({ status: 'failed', errorCode: 'command_outcome_unknown' })];
      const outcome = await executeUnknownOutcomeRetry({
        prompt: prompts[0],
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => {
          prompts = updater(prompts);
        },
        refreshActiveHistory: vi.fn(async () => {}),
        fetchDetail: vi.fn(async () => ({
          ok: true,
          status: 200,
          data: { commands: [] },
        })) as any,
        dispatchCommand: vi.fn(async (_r, _h, _g, _c, clientCmdId) => ({
          ok: false,
          status: 400,
          data: null,
          errorCode: 'command_cancelled',
          errorMessage: formatRemoteErrorCode('command_cancelled'),
          errorPayload: { receipt: { status, client_cmd_id: clientCmdId } },
          outcome: 'failed' as const,
          clientCmdId: clientCmdId ?? '',
        })) as any,
      });

      expect(outcome).toBe('resent_failed');
      expect(prompts[0].status).toBe('failed');
      expect(prompts[0].errorCode).toBe('command_cancelled');
      expect(prompts[0].retryCommand).toBeUndefined();
    }
  });
});

describe('classifyRemoteCommandResult, canInterruptAfterStart & settleApprovalDispatch', () => {
  it('classifies HTTP 200 responses with cancelled/canceled receipts as failed', () => {
    for (const status of CANCELLED_VARIANTS) {
      const classified = classifyRemoteCommandResult({
        result: {
          ok: true,
          status: 200,
          data: { receipt: { status } },
        },
        command: { action: 'send_prompt', text: 'hello' },
        hubSessionId: 'hub_1',
        clientCmdId: 'cmd_orig',
        deliveredQuestionId: () => undefined,
      });
      expect(classified.ok).toBe(false);
      expect(classified.outcome).toBe('failed');
      expect(classified.errorCode).toBe('command_cancelled');
      expect(classified.errorMessage).toBe(formatRemoteErrorCode('command_cancelled'));
    }

    const withExplicitCode = classifyRemoteCommandResult({
      result: {
        ok: true,
        status: 200,
        data: { receipt: { status: 'canceled', code: 'turn_aborted' } },
      },
      command: { action: 'send_prompt', text: 'hello' },
      hubSessionId: 'hub_1',
      clientCmdId: 'cmd_orig',
      deliveredQuestionId: () => undefined,
    });
    expect(withExplicitCode.ok).toBe(false);
    expect(withExplicitCode.outcome).toBe('failed');
    expect(withExplicitCode.errorCode).toBe('turn_aborted');
  });

  it('prevents canInterruptAfterStart from treating cancelled start receipts as indeterminate', () => {
    const session = makeSession({ currentTurnId: 'turn_live' });
    for (const status of CANCELLED_VARIANTS) {
      expect(
        canInterruptAfterStart(session, 'gen_1', 1_000, {
          ok: false,
          status: 504,
          data: null,
          errorPayload: { receipt: { status } },
        }),
      ).toBe(false);
      expect(
        canInterruptAfterStart(session, 'gen_1', 1_000, {
          ok: false,
          status: 0,
          data: { receipt: { status } },
        }),
      ).toBe(false);
    }
  });

  it('clears pending approval clientCmdId on cancelled/canceled terminal receipts so retries mint a fresh ID', () => {
    for (const status of CANCELLED_VARIANTS) {
      const cmdIds = new Map<string, string>();
      const firstId = getOrCreateApprovalCmdId(cmdIds, 'approval_1', true, () => 'cmd_ap_1');
      settleApprovalDispatch(cmdIds, 'approval_1', true, {
        ok: false,
        data: null,
        errorCode: 'command_outcome_unknown',
      });
      expect(getOrCreateApprovalCmdId(cmdIds, 'approval_1', true, () => 'cmd_ap_unused')).toBe(firstId);

      const settled = settleApprovalDispatch(cmdIds, 'approval_1', true, {
        ok: false,
        data: null,
        errorCode: 'command_cancelled',
        errorPayload: { receipt: { status, client_cmd_id: firstId } },
      });
      expect(settled.outcome).toBe(false);
      expect(settled.succeeded).toBe(false);
      expect(getOrCreateApprovalCmdId(cmdIds, 'approval_1', true, () => 'cmd_ap_2')).toBe('cmd_ap_2');
    }
  });
});
