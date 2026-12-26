import { describe, it, expect, vi } from 'vitest';
import {
  LocalCommandReceiptBuffer,
  finalizeLocalExecuteResult,
  readSessionDirect,
} from '../src/local-runner-readback.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';

describe('local-direct canonical RemoteCommandRecord envelopes', () => {
  it('emits canonical RemoteCommandRecord envelopes from listForSession while preserving get() compatibility', () => {
    const buffer = new LocalCommandReceiptBuffer();
    const promptCmd = { action: 'send_prompt', text: 'Inspect local build' };

    finalizeLocalExecuteResult({
      res: {
        ok: true,
        status: 200,
        json: {
          type: 'result',
          result: {
            client_cmd_id: 'cmd_ok_1',
            hub_session_id: 'hub_1',
            status: 'accepted',
            result: { turn: { id: 'turn_1' } },
          },
        },
      },
      localId: 'local-osmat-runner',
      hubSessionId: 'hub_1',
      clientCmdId: 'cmd_ok_1',
      hostGeneration: 'gen_local_1',
      command: promptCmd,
      buffer,
    });

    finalizeLocalExecuteResult({
      res: { ok: false, status: 499, json: null },
      localId: 'local-osmat-runner',
      hubSessionId: 'hub_1',
      clientCmdId: 'cmd_abort_2',
      hostGeneration: 'gen_local_1',
      command: { action: 'interrupt' },
      buffer,
    });

    const listed = buffer.listForSession('local-osmat-runner', 'hub_1');
    expect(listed).toEqual([
      {
        command: {
          client_cmd_id: 'cmd_ok_1',
          hub_session_id: 'hub_1',
          host_generation: 'gen_local_1',
          command: { action: 'send_prompt', text: 'Inspect local build' },
        },
        receipt: {
          client_cmd_id: 'cmd_ok_1',
          status: 'accepted',
          result: { turn: { id: 'turn_1' } },
        },
      },
      {
        command: {
          client_cmd_id: 'cmd_abort_2',
          hub_session_id: 'hub_1',
          host_generation: 'gen_local_1',
          command: { action: 'interrupt' },
        },
        receipt: {
          client_cmd_id: 'cmd_abort_2',
          status: 'indeterminate',
          code: 'command_outcome_unknown',
          message: 'Client aborted while local command was in flight.',
          error: 'command_outcome_unknown',
        },
      },
    ]);

    const directGet = buffer.get('cmd_ok_1');
    expect(directGet).toMatchObject({
      client_cmd_id: 'cmd_ok_1',
      hub_session_id: 'hub_1',
      runner_id: 'local-osmat-runner',
      status: 'accepted',
      host_generation: 'gen_local_1',
      command: { action: 'send_prompt', text: 'Inspect local build' },
    });
    expect(typeof directGet?.recorded_at).toBe('number');
  });

  it('preserves recorded host_generation and command when readLocalSessionDirect reconciles a receipt from raw events', async () => {
    const buffer = new LocalCommandReceiptBuffer();
    finalizeLocalExecuteResult({
      res: { ok: false, status: 499, json: null },
      localId: 'local-osmat-runner',
      hubSessionId: 'hub_2',
      clientCmdId: 'cmd_reconcile_1',
      hostGeneration: 'gen_2',
      command: { action: 'send_prompt', text: 'Resume after abort' },
      buffer,
    });

    const res = await readSessionDirect({
      requestLocalApi: async (_port, _method, path) => {
        if (path.startsWith('/api/events')) {
          return {
            ok: true,
            status: 200,
            json: {
              type: 'result',
              result: {
                cursor: 5,
                events: [
                  {
                    cursor: 5,
                    payload: {
                      type: 'receipt',
                      hub_session_id: 'hub_2',
                      receipt: {
                        client_cmd_id: 'cmd_reconcile_1',
                        hub_session_id: 'hub_2',
                        status: 'accepted',
                        result: { turn: { id: 'turn_99' } },
                      },
                    },
                  },
                ],
              },
            },
          };
        }
        return {
          ok: true,
          status: 200,
          json: {
            type: 'result',
            result: {
              cursor: 5,
              sessions: [{ hub_session_id: 'hub_2', execution_state: 'idle', control_connected: true }],
            },
          },
        };
      },
      receiptBuffer: buffer,
      port: 4321,
      runnerId: 'local-osmat-runner',
      hubSessionId: 'hub_2',
      after: 0,
      commandId: 'cmd_reconcile_1',
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ commandId: 'cmd_reconcile_1', status: 'accepted' });
    expect(buffer.listForSession('local-osmat-runner', 'hub_2')).toEqual([
      {
        command: {
          client_cmd_id: 'cmd_reconcile_1',
          hub_session_id: 'hub_2',
          host_generation: 'gen_2',
          command: { action: 'send_prompt', text: 'Resume after abort' },
        },
        receipt: {
          client_cmd_id: 'cmd_reconcile_1',
          status: 'accepted',
          result: { turn: { id: 'turn_99' } },
        },
      },
    ]);
  });

  it('forwards host_generation and command from executeCommandDirect into fetchLocalSessionDetailFallback', async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/status')) {
        return new Response(
          JSON.stringify({
            type: 'result',
            result: { host_generation: 'gen_live_7', device_id: null, online: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/')) {
        return new Response('', { status: 200, headers: { 'x-agenthub-csrf': 'csrf_token_1234567890' } });
      }
      if (url.endsWith('/api/execute') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            type: 'result',
            result: {
              client_cmd_id: 'cmd_live_1',
              hub_session_id: 'hub_live_1',
              status: 'accepted',
              result: { turn: { id: 'turn_live_1' } },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/snapshot')) {
        return new Response(
          JSON.stringify({
            type: 'result',
            result: {
              cursor: 7,
              sessions: [
                {
                  hub_session_id: 'hub_live_1',
                  provider: 'codex',
                  provider_session_id: 'thread_live_1',
                  workspace_path: '/repo',
                  execution_state: 'idle',
                  control_connected: true,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          pid: 100,
          port: 4455,
          hostGeneration: 'gen_live_7',
          deviceId: null,
          managed: true,
        }),
        getCandidateLocalWebTokens: () => ['tok_local'],
      } as never,
      productStore: {
        getSettings: () => ({}),
      } as never,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const execRes = await client.executeCommandDirect('local-osmat-runner', {
      client_cmd_id: 'cmd_live_1',
      hub_session_id: 'hub_live_1',
      command: { action: 'send_prompt', text: 'Ship it' },
    });
    expect(execRes.status).toBe(200);
    expect(execRes.body.ok).toBe(true);

    const detailRes = await client.fetchLocalSessionDetailFallback('local-osmat-runner', 'hub_live_1');
    expect(detailRes.handled).toBe(true);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.commands).toEqual([
      {
        command: {
          client_cmd_id: 'cmd_live_1',
          hub_session_id: 'hub_live_1',
          host_generation: 'gen_live_7',
          command: { action: 'send_prompt', text: 'Ship it' },
        },
        receipt: {
          client_cmd_id: 'cmd_live_1',
          status: 'accepted',
          result: { turn: { id: 'turn_live_1' } },
        },
      },
    ]);
  });
});
