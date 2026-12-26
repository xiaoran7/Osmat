import { describe, it, expect, vi, afterEach } from 'vitest';
import type { RemoteCommandRecord, RemoteSessionDetail } from '@xiaoran7/agenthub-remote-core/fold';
import { LocalCommandReceiptBuffer, finalizeLocalExecuteResult } from '../../server/src/local-runner-readback';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import {
  acceptedTurnPrompt,
  commandPrompt,
  commandsForTranscript,
  replayUserSlots,
} from '../src/lib/remoteFollowUps';
import {
  executeUnknownOutcomeRetry,
  resolveRemoteCommandRetryStatus,
  type OptimisticRemotePrompt,
} from '../src/lib/remoteCommandRetry';
import { reconcileUnknownCandidateConnect } from '../src/lib/remoteCandidateConnect';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('local-direct command envelope folding & local-first reconcile', () => {
  it('folds local-direct canonical RemoteCommandRecord items without throwing and renders prompt + stop notice', () => {
    const buffer = new LocalCommandReceiptBuffer();
    finalizeLocalExecuteResult({
      res: {
        ok: true,
        status: 200,
        json: {
          type: 'result',
          result: {
            client_cmd_id: 'cmd_user_1',
            hub_session_id: 'hub_local',
            status: 'accepted',
            result: { turn: { id: 'turn_1' } },
          },
        },
      },
      localId: 'local-osmat-runner',
      hubSessionId: 'hub_local',
      clientCmdId: 'cmd_user_1',
      hostGeneration: 'gen_1',
      command: { action: 'send_prompt', text: 'Check tests' },
      buffer,
    });

    finalizeLocalExecuteResult({
      res: {
        ok: true,
        status: 200,
        json: {
          type: 'result',
          result: {
            client_cmd_id: 'cmd_stop_2',
            hub_session_id: 'hub_local',
            status: 'accepted',
            code: 'codex_command_stop_unconfirmed',
          },
        },
      },
      localId: 'local-osmat-runner',
      hubSessionId: 'hub_local',
      clientCmdId: 'cmd_stop_2',
      hostGeneration: 'gen_1',
      command: { action: 'interrupt' },
      buffer,
    });

    const commands = buffer.listForSession('local-osmat-runner', 'hub_local') as unknown as RemoteCommandRecord[];
    const folded = foldRemoteEvents([], 'hub_local', commands, 'turn_1');
    expect(folded.items.some((item) => item.kind === 'user' && item.text === 'Check tests')).toBe(true);
    expect(folded.items.some((item) => item.id === 'stop:cmd_stop_2' && item.kind === 'system')).toBe(true);

    const retryDecision = resolveRemoteCommandRetryStatus({ commands }, 'cmd_user_1', 'hub_local');
    expect(retryDecision).toEqual({
      action: 'reconcile',
      reason: 'committed',
      status: 'accepted',
      turnId: 'turn_1',
    });
  });

  it('safely skips malformed or flat legacy command records without throwing TypeError', () => {
    const malformed = [
      { client_cmd_id: 'flat_1', hub_session_id: 'hub_x', status: 'accepted' },
      { command: null, receipt: { status: 'accepted' } },
      { command: { client_cmd_id: 'partial_1', hub_session_id: 'hub_x' }, receipt: { status: 123 } },
      null,
    ] as unknown as RemoteCommandRecord[];

    expect(commandPrompt(malformed[0]!)).toBeUndefined();
    expect(acceptedTurnPrompt(malformed, 'hub_x', 'turn_1')).toBeUndefined();
    expect(() => replayUserSlots(malformed)).not.toThrow();
    expect(commandsForTranscript([], malformed)).toEqual([]);
    expect(() => foldRemoteEvents([], 'hub_x', malformed, 'turn_1')).not.toThrow();
    expect(resolveRemoteCommandRetryStatus({ commands: malformed }, 'flat_1', 'hub_x')).toEqual({
      action: 'resend',
      reason: 'not_found',
    });
    expect(resolveRemoteCommandRetryStatus({ commands: malformed }, 'partial_1', 'hub_x')).toEqual({
      action: 'resend',
      reason: 'indeterminate',
      status: '',
      errorCode: 'indeterminate',
    });
  });

  it('reconcileUnknownCandidateConnect defaults to local-first detail read (gateway=false) and preserves thread identity', async () => {
    const fetchDetail = vi.fn(
      async (runnerId: string, hubSessionId: string, _signal?: AbortSignal, gateway = false) => {
        if (gateway && runnerId === 'local-osmat-runner') {
          return { ok: false as const, status: 503, data: null };
        }
        const detail: RemoteSessionDetail = {
          binding: {
            hub_session_id: hubSessionId,
            provider_session_id: 'thread_codex_42',
            workspace_path: '/workspace/osmat',
            execution_state: 'idle',
            control_connected: true,
          },
          cursor: 3,
          commands: [
            {
              command: {
                client_cmd_id: 'cmd_conn_42',
                hub_session_id: hubSessionId,
                host_generation: 'gen_local',
                command: {
                  action: 'connect',
                  mode: 'resume',
                  workspace_path: '/workspace/osmat',
                  provider_session_id: 'thread_codex_42',
                },
              },
              receipt: { status: 'accepted' },
            },
          ],
        };
        return { ok: true as const, status: 200, data: detail };
      },
    );

    const res = await reconcileUnknownCandidateConnect({
      runnerId: 'local-osmat-runner',
      hubSessionId: 'hub_cand_42',
      clientCmdId: 'cmd_conn_42',
      fetchDetail,
    });

    expect(fetchDetail).toHaveBeenCalledWith('local-osmat-runner', 'hub_cand_42', undefined, false);
    expect(res.status).toBe('reconciled');
    if (res.status === 'reconciled') {
      expect(res.binding?.provider_session_id).toBe('thread_codex_42');
      expect(res.binding?.hub_session_id).toBe('hub_cand_42');
    }
  });

  it('executeUnknownOutcomeRetry uses local-first detail read and reconciles committed local command without re-dispatching', async () => {
    const prompt: OptimisticRemotePrompt = {
      id: 'opt_local_1',
      runnerId: 'local-osmat-runner',
      hubSessionId: 'hub_local_retry',
      text: 'Do not double-send',
      clientCmdId: 'cmd_local_retry_1',
      createdAt: 1,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'gen_1', command: { action: 'send_prompt', text: 'Do not double-send' } },
    };
    let prompts = [prompt];
    const fetchDetail = vi.fn(
      async (runnerId: string, hubSessionId: string, _signal?: AbortSignal, gateway = false) => {
        if (gateway && runnerId === 'local-osmat-runner') {
          return { ok: false as const, status: 503, data: null };
        }
        return {
          ok: true as const,
          status: 200,
          data: {
            binding: null,
            cursor: 4,
            commands: [
              {
                command: {
                  client_cmd_id: 'cmd_local_retry_1',
                  hub_session_id: hubSessionId,
                  host_generation: 'gen_1',
                  command: { action: 'send_prompt', text: 'Do not double-send' },
                },
                receipt: { status: 'accepted', result: { turn: { id: 'turn_local_7' } } },
              },
            ],
          } as RemoteSessionDetail,
        };
      },
    );
    const dispatchCommand = vi.fn(async () => ({ ok: true as const, status: 200, data: {} }));
    const refreshActiveHistory = vi.fn(async () => {});

    const outcome = await executeUnknownOutcomeRetry({
      prompt,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => {
        prompts = updater(prompts);
      },
      refreshActiveHistory,
      fetchDetail,
      dispatchCommand,
    });

    expect(outcome).toBe('reconciled');
    expect(fetchDetail).toHaveBeenCalledWith('local-osmat-runner', 'hub_local_retry', undefined, false);
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn_local_7', retryCommand: undefined });
    expect(refreshActiveHistory).toHaveBeenCalledWith(true);
  });
});
