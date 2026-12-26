/**
 * Behavioral regression tests for local-direct 4xx error preservation,
 * full receipt metadata serialization, and `/api/events` receipt reconciliation
 * (`local-runner-receipt-reconciliation.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import {
  extractLocalRejectedError,
  extractReceiptsFromRawEvents,
  translateLocalExecuteResponse,
} from '../src/local-runner-protocol.js';
import { LocalCommandReceiptBuffer } from '../src/local-runner-readback.js';

const CSRF_TOKEN = '0123456789abcdef0123456789abcdef';

function makeDirectClient(fetchImpl: typeof fetch, runnerId = 'runner-local-1'): LocalOsmatRunnerDirectClient {
  return new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({
        running: true,
        port: 4200,
        deviceId: runnerId,
        deviceName: 'Local-Workstation',
        hostGeneration: 'gen-local-1',
      }),
      getCandidateLocalWebTokens: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
    productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    fetchImpl,
  });
}

describe('local-runner 4xx error preservation and receipt reconciliation', () => {
  it('preserves non-envelope 4xx error codes and messages while keeping empty 4xx fallback', () => {
    const approvalRes = translateLocalExecuteResponse(
      { ok: false, status: 400, json: { error: 'approval_not_pending', message: 'Approval already resolved' } },
      'runner-1',
      'hub-1',
      'cmd-1',
    );
    expect(approvalRes.result.status).toBe(400);
    expect(approvalRes.result.body).toEqual({
      ok: false,
      local_direct: true,
      error: 'approval_not_pending',
      code: 'approval_not_pending',
      message: 'Approval already resolved',
    });
    expect(approvalRes.invalidateRunnerStatus).toBe(false);
    expect(approvalRes.invalidateSnapshots).toBe(false);

    const questionRes = translateLocalExecuteResponse(
      { ok: false, status: 409, json: { code: 'question_not_pending', message: 'Question already answered' } },
      'runner-1',
      'hub-1',
      'cmd-2',
    );
    expect(questionRes.result.status).toBe(409);
    expect(questionRes.result.body).toEqual({
      ok: false,
      local_direct: true,
      error: 'question_not_pending',
      code: 'question_not_pending',
      message: 'Question already answered',
    });
    expect(questionRes.invalidateRunnerStatus).toBe(true);
    expect(questionRes.invalidateSnapshots).toBe(true);

    const mismatch400 = translateLocalExecuteResponse(
      { ok: false, status: 400, json: { error: 'host_generation_mismatch', message: 'Stale host generation' } },
      'runner-1',
      'hub-1',
      'cmd-3',
    );
    expect(mismatch400.result.status).toBe(400);
    expect(mismatch400.result.body.error).toBe('host_generation_mismatch');
    expect(mismatch400.invalidateRunnerStatus).toBe(true);
    expect(mismatch400.invalidateSnapshots).toBe(true);

    const emptyRes = translateLocalExecuteResponse(
      { ok: false, status: 400, json: null },
      'runner-1',
      'hub-1',
      'cmd-4',
    );
    expect(emptyRes.result.body).toEqual({
      ok: false,
      local_direct: true,
      error: 'local_runner_rejected',
    });
    expect(extractLocalRejectedError({})).toEqual({ code: 'local_runner_rejected' });
  });

  it('keeps indeterminate receipt contract returning ok: false with error: indeterminate', () => {
    const res = translateLocalExecuteResponse(
      {
        ok: true,
        status: 200,
        json: {
          type: 'receipt',
          result: { status: 'indeterminate', client_cmd_id: 'cmd-indet', hub_session_id: 'hub-1' },
        },
      },
      'runner-1',
      'hub-1',
      'cmd-indet',
    );
    expect(res.result.status).toBe(200);
    expect(res.result.body.ok).toBe(false);
    expect(res.result.body.error).toBe('indeterminate');
    expect(res.result.body.indeterminate).toBe(true);
    expect(res.result.body.commandId).toBe('cmd-indet');
    expect(res.invalidateRunnerStatus).toBe(false);
    expect(res.invalidateSnapshots).toBe(true);
  });

  it('delegates success, rejected/failed receipts to normalizeCommandReceiptResponse and returns 502 for unknown outcomes', () => {
    for (const status of ['accepted', 'running', 'succeeded'] as const) {
      const okRes = translateLocalExecuteResponse(
        {
          ok: true,
          status: 200,
          json: {
            type: 'receipt',
            result: { status, client_cmd_id: `cmd-${status}`, hub_session_id: 'hub-1' },
          },
        },
        'runner-1',
        'hub-1',
        `cmd-${status}`,
      );
      expect(okRes.result.status).toBe(200);
      expect(okRes.result.body).toMatchObject({
        ok: true,
        local_direct: true,
        runner_id: 'runner-1',
        hub_session_id: 'hub-1',
        receipt: { status, client_cmd_id: `cmd-${status}`, hub_session_id: 'hub-1' },
      });
      expect(okRes.invalidateRunnerStatus).toBe(false);
      expect(okRes.invalidateSnapshots).toBe(true);
    }

    const rejectedMismatch = translateLocalExecuteResponse(
      {
        ok: true,
        status: 200,
        json: {
          type: 'receipt',
          result: {
            status: 'rejected',
            code: 'host_generation_mismatch',
            message: 'Host generation changed',
            client_cmd_id: 'cmd-rej-gen',
          },
        },
      },
      'runner-1',
      'hub-1',
      'cmd-rej-gen',
    );
    expect(rejectedMismatch.result.status).toBe(409);
    expect(rejectedMismatch.result.body).toMatchObject({
      ok: false,
      local_direct: true,
      error: 'host_generation_mismatch',
      message: 'Host generation changed',
    });
    expect(rejectedMismatch.invalidateRunnerStatus).toBe(true);
    expect(rejectedMismatch.invalidateSnapshots).toBe(true);

    const unknownOutcome = translateLocalExecuteResponse(
      { ok: false, status: 500, json: { error: 'internal_error' } },
      'runner-1',
      'hub-1',
      'cmd-unknown-500',
    );
    expect(unknownOutcome.result.status).toBe(502);
    expect(unknownOutcome.result.body).toMatchObject({
      ok: false,
      local_direct: true,
      indeterminate: true,
      error: 'command_outcome_unknown',
      commandId: 'cmd-unknown-500',
    });
    expect(unknownOutcome.invalidateRunnerStatus).toBe(false);
    expect(unknownOutcome.invalidateSnapshots).toBe(true);
  });

  it('serializes client_cmd_id, message, and error in listForSession while keeping status/code/result', () => {
    const buf = new LocalCommandReceiptBuffer();
    buf.record({
      client_cmd_id: 'cmd-q-1',
      hub_session_id: 'hub-1',
      runner_id: 'runner-1',
      status: 'rejected',
      code: 'question_not_pending',
      message: 'Question already answered on mobile',
      command: { action: 'answer_question', question_id: 'q-1' },
      receipt: {
        client_cmd_id: 'cmd-q-1',
        status: 'rejected',
        code: 'question_not_pending',
        result: { question_id: 'q-1' },
      },
    });
    buf.record({
      client_cmd_id: 'cmd-a-1',
      hub_session_id: 'hub-1',
      runner_id: 'runner-1',
      status: 'accepted',
      command: { action: 'approve', approval_id: 'ap-1' },
      receipt: {
        client_cmd_id: 'cmd-a-1',
        status: 'accepted',
        result: { approved: true },
      },
    });

    const listed = buf.listForSession('runner-1', 'hub-1');
    expect(listed).toHaveLength(2);
    expect(listed[0]?.receipt).toEqual({
      client_cmd_id: 'cmd-q-1',
      status: 'rejected',
      code: 'question_not_pending',
      message: 'Question already answered on mobile',
      error: 'question_not_pending',
      result: { question_id: 'q-1' },
    });
    expect(listed[1]?.receipt).toEqual({
      client_cmd_id: 'cmd-a-1',
      status: 'accepted',
      result: { approved: true },
    });
  });

  it('extracts normalized receipts from raw /api/events and prevents terminal-to-indeterminate downgrade', () => {
    const rawEvents = [
      { cursor: 1, payload: { type: 'event', event: { hub_session_id: 'hub-1', kind: 'delta' } } },
      {
        cursor: 2,
        payload: {
          type: 'receipt',
          receipt: {
            client_cmd_id: 'cmd-1',
            hub_session_id: 'hub-1',
            status: 'rejected',
            code: 'question_not_pending',
            message: 'Already answered',
            error: 'question_not_pending',
          },
        },
      },
      {
        cursor: 3,
        payload: {
          type: 'receipt',
          receipt: {
            client_cmd_id: 'cmd-other',
            hub_session_id: 'hub-2',
            status: 'accepted',
          },
        },
      },
    ];

    const filtered = extractReceiptsFromRawEvents(rawEvents, 'hub-1');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({
      client_cmd_id: 'cmd-1',
      hub_session_id: 'hub-1',
      status: 'rejected',
      code: 'question_not_pending',
      message: 'Already answered',
      error: 'question_not_pending',
    });

    const buf = new LocalCommandReceiptBuffer();
    buf.record({
      client_cmd_id: 'cmd-1',
      hub_session_id: 'hub-1',
      runner_id: 'runner-1',
      status: 'indeterminate',
    });
    expect(buf.hasPendingIndeterminate('runner-1', 'hub-1')).toBe(true);
    expect(buf.ingestRawEventReceipts('runner-1', rawEvents, 'hub-1')).toBe(1);
    expect(buf.hasPendingIndeterminate('runner-1', 'hub-1')).toBe(false);
    expect(buf.get('cmd-1')?.status).toBe('rejected');

    // A stale indeterminate frame must not downgrade an already-terminal receipt
    buf.ingestRawEventReceipts(
      'runner-1',
      [{ cursor: 4, payload: { type: 'receipt', receipt: { client_cmd_id: 'cmd-1', hub_session_id: 'hub-1', status: 'indeterminate' } } }],
      'hub-1',
    );
    expect(buf.get('cmd-1')?.status).toBe('rejected');
  });

  it('passively reconciles indeterminate receipts during fetchLocalEventsFallback with zero extra requests', async () => {
    const requestedPaths: string[] = [];
    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      requestedPaths.push(`${u.pathname}${u.search}`);
      if (u.pathname === '/') {
        return new Response('<html></html>', { status: 200, headers: { 'X-AgentHub-Csrf': CSRF_TOKEN } });
      }
      if (u.pathname === '/api/execute') {
        return new Response(JSON.stringify({
          type: 'receipt',
          result: { status: 'indeterminate', client_cmd_id: 'cmd-passive-1', hub_session_id: 'hub-1' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/api/events') {
        return new Response(JSON.stringify({
          type: 'events',
          result: {
            cursor: 5,
            has_more: false,
            events: [{
              cursor: 5,
              payload: {
                type: 'receipt',
                receipt: {
                  client_cmd_id: 'cmd-passive-1',
                  hub_session_id: 'hub-1',
                  status: 'accepted',
                  result: { delivered: true },
                },
              },
            }],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/api/snapshot') {
        return new Response(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: 5,
            sessions: [{ hub_session_id: 'hub-1', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    const execRes = await client.executeCommandDirect('runner-local-1', {
      client_cmd_id: 'cmd-passive-1',
      hub_session_id: 'hub-1',
      command: { action: 'approve', approval_id: 'ap-1' },
    });
    expect(execRes.body.ok).toBe(false);
    expect(execRes.body.error).toBe('indeterminate');

    requestedPaths.length = 0;
    const evRes = await client.fetchLocalEventsFallback('runner-local-1', 0, 200, 'hub-1');
    expect(evRes.status).toBe(200);
    expect(requestedPaths).toEqual(['/api/events?after=0&limit=200']);

    // Detail fallback should now see accepted status with ZERO extra /api/events calls
    requestedPaths.length = 0;
    const detail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-1');
    expect(detail.status).toBe(200);
    expect(requestedPaths).toEqual(['/api/snapshot']);
    const commands = detail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands).toHaveLength(1);
    expect(commands[0]?.receipt).toEqual({
      client_cmd_id: 'cmd-passive-1',
      status: 'accepted',
      result: { delivered: true },
    });
  });

  it('conditionally reconciles pending indeterminate receipts in fetchLocalSessionDetailFallback and skips /api/events when clean', async () => {
    const requestedPaths: string[] = [];
    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      requestedPaths.push(`${u.pathname}${u.search}`);
      if (u.pathname === '/') {
        return new Response('<html></html>', { status: 200, headers: { 'X-AgentHub-Csrf': CSRF_TOKEN } });
      }
      if (u.pathname === '/api/execute') {
        return new Response(JSON.stringify({
          type: 'receipt',
          result: { status: 'indeterminate', client_cmd_id: 'cmd-detail-1', hub_session_id: 'hub-1' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/api/snapshot') {
        return new Response(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: 9,
            sessions: [{ hub_session_id: 'hub-1', agent: 'codex', execution_state: 'idle' }],
            pending_approvals: [],
            pending_questions: [],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.pathname === '/api/events') {
        return new Response(JSON.stringify({
          type: 'events',
          result: {
            cursor: 9,
            has_more: false,
            events: [{
              cursor: 9,
              payload: {
                type: 'receipt',
                receipt: {
                  client_cmd_id: 'cmd-detail-1',
                  hub_session_id: 'hub-1',
                  status: 'rejected',
                  code: 'question_not_pending',
                  message: 'Question expired before answer',
                },
              },
            }],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    // Clean session detail: zero /api/events calls
    const cleanDetail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-1');
    expect(cleanDetail.status).toBe(200);
    expect(requestedPaths).toEqual(['/api/snapshot']);

    // Introduce an indeterminate receipt
    await client.executeCommandDirect('runner-local-1', {
      client_cmd_id: 'cmd-detail-1',
      hub_session_id: 'hub-1',
      command: { action: 'answer_question', question_id: 'q-9' },
    });

    // Detail fallback performs one bounded /api/events?after=0&limit=200 call and reconciles
    requestedPaths.length = 0;
    const reconciledDetail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-1');
    expect(reconciledDetail.status).toBe(200);
    expect(requestedPaths).toEqual(['/api/snapshot', '/api/events?after=0&limit=200']);
    const commands = reconciledDetail.body.commands as Array<{ receipt: Record<string, unknown> }>;
    expect(commands).toHaveLength(1);
    expect(commands[0]?.receipt).toEqual({
      client_cmd_id: 'cmd-detail-1',
      status: 'rejected',
      code: 'question_not_pending',
      message: 'Question expired before answer',
      error: 'question_not_pending',
    });

    // Subsequent detail fallback sees terminal receipt and skips /api/events again
    requestedPaths.length = 0;
    const afterReconciledDetail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-1');
    expect(afterReconciledDetail.status).toBe(200);
    expect(requestedPaths).toEqual(['/api/snapshot']);
  });

  it('preserves 404 on missing binding and normalizes valid binding via normalizeLocalSessionBinding', async () => {
    const requestedPaths: string[] = [];
    const client = makeDirectClient(async (url) => {
      const u = new URL(String(url));
      requestedPaths.push(`${u.pathname}${u.search}`);
      if (u.pathname === '/api/snapshot') {
        return new Response(JSON.stringify({
          type: 'snapshot',
          result: {
            cursor: 12,
            sessions: [{
              hub_session_id: 'hub-norm-1',
              agent: 'codex',
              execution_state: 'idle',
              control_connected: true,
              desktop_active: true,
            }],
            pending_approvals: [],
            pending_questions: [],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    const missing = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-missing');
    expect(missing).toEqual({ handled: false, status: 404, body: {} });
    expect(requestedPaths).toEqual(['/api/snapshot']);

    requestedPaths.length = 0;
    const detail = await client.fetchLocalSessionDetailFallback('runner-local-1', 'hub-norm-1');
    expect(detail.handled).toBe(true);
    expect(detail.status).toBe(200);
    expect(requestedPaths).toEqual(['/api/snapshot']);
    const binding = detail.body.binding as Record<string, unknown>;
    expect(binding.host_generation).toBe('gen-local-1');
    expect(binding.desktop_active).toBe(false);
    expect(binding.control_connected).toBe(true);
  });
});
