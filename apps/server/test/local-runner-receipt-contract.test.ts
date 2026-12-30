/**
 * Behavioral regression tests for local runner receipt status parity,
 * monotonic non-downgrade guards, HTTP 408/429 indeterminate classification,
 * and pending receipt reconciliation (`local-runner-receipt-contract.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { isIndeterminateCommandStatus } from '../src/cross-device-pc-actions.js';
import {
  extractReceiptsFromRawEvents,
  isIndeterminateHttpStatus,
  normalizeCommandReceiptResponse,
  type LocalReceiptStatus,
} from '../src/local-runner-protocol.js';
import {
  LocalCommandReceiptBuffer,
  finalizeLocalExecuteResult,
  readSessionDirect,
  recordTranslatedLocalExecuteReceipt,
  type LocalApiRequester,
} from '../src/local-runner-readback.js';
import { reconcilePendingLocalReceipts } from '../src/local-runner-receipt-reconcile.js';

describe('local runner receipt status contract', () => {
  it('extracts all seven receipt statuses and normalizes canceled to cancelled', () => {
    const rawEvents = [
      { cursor: 1, payload: { type: 'receipt', receipt: { client_cmd_id: 'c-acc', hub_session_id: 'h1', status: 'accepted' } } },
      { cursor: 2, payload: { type: 'receipt', receipt: { client_cmd_id: 'c-run', hub_session_id: 'h1', status: 'running' } } },
      { cursor: 3, payload: { type: 'receipt', receipt: { client_cmd_id: 'c-suc', hub_session_id: 'h1', status: 'succeeded' } } },
      { cursor: 4, payload: { type: 'receipt', receipt: { client_cmd_id: 'c-fai', hub_session_id: 'h1', status: 'failed', code: 'exec_err', message: 'boom' } } },
      { cursor: 5, payload: { type: 'receipt', receipt: { client_cmd_id: 'c-rej', hub_session_id: 'h1', status: 'rejected', code: 'denied' } } },
      { cursor: 6, payload: { type: 'receipt', receipt: { client_cmd_id: 'c-can', hub_session_id: 'h1', status: 'cancelled' } } },
      { cursor: 7, payload: { type: 'receipt', receipt: { client_cmd_id: 'c-us', hub_session_id: 'h1', status: 'canceled' } } },
      { cursor: 8, payload: { type: 'receipt', receipt: { client_cmd_id: 'c-ind', hub_session_id: 'h1', status: 'indeterminate' } } },
      { cursor: 9, payload: { type: 'receipt', receipt: { client_cmd_id: 'c-unk', hub_session_id: 'h1', status: 'bogus_status' } } },
    ];

    const extracted = extractReceiptsFromRawEvents(rawEvents, 'h1');
    expect(extracted.map((item) => [item.client_cmd_id, item.status])).toEqual([
      ['c-acc', 'accepted'],
      ['c-run', 'running'],
      ['c-suc', 'succeeded'],
      ['c-fai', 'failed'],
      ['c-rej', 'rejected'],
      ['c-can', 'cancelled'],
      ['c-us', 'cancelled'],
      ['c-ind', 'indeterminate'],
    ]);
    expect(extracted.find((item) => item.client_cmd_id === 'c-fai')).toMatchObject({
      status: 'failed',
      code: 'exec_err',
      message: 'boom',
    });
  });

  it('normalizes cancelled/canceled receipts to clean non-ok responses with command_cancelled default code', () => {
    for (const rawStatus of ['cancelled', 'canceled']) {
      const normalized = normalizeCommandReceiptResponse(
        200,
        { ok: true, receipt: { status: rawStatus, client_cmd_id: 'cmd-c1' } },
        { runnerId: 'runner-1', localDirect: false },
      );
      expect(normalized.status).toBe(400);
      expect(normalized.body).toMatchObject({
        ok: false,
        error: 'command_cancelled',
        code: 'command_cancelled',
        message: 'command_cancelled',
      });
    }

    const withExplicitCode = normalizeCommandReceiptResponse(
      200,
      { ok: true, receipt: { status: 'cancelled', code: 'user_interrupted', message: 'Stopped by user' } },
      { runnerId: 'runner-1', localDirect: true },
    );
    expect(withExplicitCode.status).toBe(400);
    expect(withExplicitCode.body).toMatchObject({
      ok: false,
      local_direct: true,
      error: 'user_interrupted',
      code: 'user_interrupted',
      message: 'Stopped by user',
    });

    const indeterminate = normalizeCommandReceiptResponse(
      200,
      { ok: true, receipt: { status: 'indeterminate', client_cmd_id: 'cmd-i1' } },
      { runnerId: 'runner-1', localDirect: true },
    );
    expect(indeterminate.status).toBe(200);
    expect(indeterminate.body.ok).toBe(false);
    expect(indeterminate.body.indeterminate).toBe(true);
    expect(indeterminate.body.error).toBe('indeterminate');
  });

  it('shares the HTTP indeterminate predicate across protocol and cross-device actions', () => {
    for (const status of [408, 429, 499, 500, 502, 503, 504]) {
      expect(isIndeterminateHttpStatus(status)).toBe(true);
      expect(isIndeterminateCommandStatus(status)).toBe(true);
    }
    for (const status of [200, 201, 400, 401, 403, 404, 409, 422]) {
      expect(isIndeterminateHttpStatus(status)).toBe(false);
      expect(isIndeterminateCommandStatus(status)).toBe(false);
    }
  });

  it('enforces monotonic rank and terminal immutability in LocalCommandReceiptBuffer.record()', () => {
    const buffer = new LocalCommandReceiptBuffer();
    const base = { client_cmd_id: 'cmd-1', hub_session_id: 'hub-1', runner_id: 'runner-1' };

    expect(buffer.record({ ...base, status: 'indeterminate', anchor_cursor: 50 })).toBe(true);
    expect(buffer.record({ ...base, status: 'indeterminate', anchor_cursor: 40 })).toBe(true);
    expect(buffer.get('runner-1', 'cmd-1')?.anchor_cursor).toBe(40);

    expect(buffer.record({ ...base, status: 'accepted' })).toBe(true);
    expect(buffer.get('runner-1', 'cmd-1')?.status).toBe('accepted');
    expect(buffer.record({ ...base, status: 'indeterminate', anchor_cursor: 10 })).toBe(false);
    expect(buffer.get('runner-1', 'cmd-1')?.status).toBe('accepted');

    expect(buffer.record({ ...base, status: 'running' })).toBe(true);
    expect(buffer.get('runner-1', 'cmd-1')?.status).toBe('running');
    expect(buffer.record({ ...base, status: 'accepted' })).toBe(false);
    expect(buffer.record({ ...base, status: 'indeterminate' })).toBe(false);
    expect(buffer.get('runner-1', 'cmd-1')?.status).toBe('running');

    expect(buffer.record({ ...base, status: 'succeeded' })).toBe(true);
    expect(buffer.get('runner-1', 'cmd-1')?.status).toBe('succeeded');

    // Terminal status must reject both lower ranks and different terminal statuses
    for (const blocked of ['indeterminate', 'accepted', 'running', 'failed', 'rejected', 'cancelled'] as LocalReceiptStatus[]) {
      expect(buffer.record({ ...base, status: blocked })).toBe(false);
      expect(buffer.get('runner-1', 'cmd-1')?.status).toBe('succeeded');
    }

    // Same terminal status update is allowed (idempotent enrichment)
    expect(buffer.record({ ...base, status: 'succeeded', message: 'done' })).toBe(true);
    expect(buffer.get('runner-1', 'cmd-1')?.message).toBe('done');
  });

  it('does not synthesize error from receiptCode for accepted, running, or succeeded entries in listForSession()', () => {
    const buffer = new LocalCommandReceiptBuffer();
    const statuses: LocalReceiptStatus[] = [
      'accepted',
      'running',
      'succeeded',
      'failed',
      'rejected',
      'cancelled',
      'indeterminate',
    ];
    for (const status of statuses) {
      buffer.record({
        client_cmd_id: `cmd-${status}`,
        hub_session_id: 'hub-list',
        runner_id: 'runner-1',
        status,
        code: `code_${status}`,
      });
    }

    const listed = buffer.listForSession('runner-1', 'hub-list');
    const byId = new Map(
      listed.map((entry) => {
        const rec = entry.receipt as Record<string, unknown>;
        return [String(rec.client_cmd_id), rec];
      }),
    );

    expect(byId.get('cmd-accepted')?.error).toBeUndefined();
    expect(byId.get('cmd-running')?.error).toBeUndefined();
    expect(byId.get('cmd-succeeded')?.error).toBeUndefined();
    expect(byId.get('cmd-failed')?.error).toBe('code_failed');
    expect(byId.get('cmd-rejected')?.error).toBe('code_rejected');
    expect(byId.get('cmd-cancelled')?.error).toBe('code_cancelled');
    expect(byId.get('cmd-indeterminate')?.error).toBe('code_indeterminate');
  });

  it('prevents late HTTP 499, 502, and 504 finalizeLocalExecuteResult outcomes from downgrading confirmed receipts', () => {
    const cases: Array<{ confirmed: LocalReceiptStatus; lateStatus: number; lateJson: unknown }> = [
      { confirmed: 'accepted', lateStatus: 499, lateJson: { error: 'CLIENT_ABORTED' } },
      { confirmed: 'running', lateStatus: 502, lateJson: null },
      { confirmed: 'succeeded', lateStatus: 504, lateJson: { type: 'error', result: { code: 'command_timeout' } } },
      { confirmed: 'failed', lateStatus: 504, lateJson: { type: 'error', result: { code: 'command_timeout' } } },
    ];

    for (const [idx, tc] of cases.entries()) {
      const buffer = new LocalCommandReceiptBuffer();
      const cmdId = `cmd-late-${idx}`;
      buffer.record({
        client_cmd_id: cmdId,
        hub_session_id: 'hub-late',
        runner_id: 'runner-1',
        status: tc.confirmed,
      });

      finalizeLocalExecuteResult({
        res: { ok: false, status: tc.lateStatus, json: tc.lateJson },
        localId: 'runner-1',
        hubSessionId: 'hub-late',
        clientCmdId: cmdId,
        anchorCursor: 99,
        buffer,
      });

      const stored = buffer.get('runner-1', cmdId);
      expect(stored?.status).toBe(tc.confirmed);
      expect(stored?.anchor_cursor).toBeUndefined();
      expect(buffer.hasPendingIndeterminate('runner-1', 'hub-late')).toBe(false);
    }
  });

  it('classifies HTTP 408 and 429 as indeterminate and persists anchor_cursor while skipping pre-delivery 503 receipt poisoning', () => {
    const buffer = new LocalCommandReceiptBuffer();

    for (const [idx, httpStatus] of [408, 429].entries()) {
      const cmdId = `cmd-http-${httpStatus}`;
      recordTranslatedLocalExecuteReceipt({
        buffer,
        runnerId: 'runner-1',
        hubSessionId: 'hub-408',
        clientCmdId: cmdId,
        anchorCursor: 120 + idx,
        result: {
          handled: true,
          status: httpStatus,
          body: { ok: false, local_direct: true, error: `http_${httpStatus}` },
        },
      });
      const stored = buffer.get('runner-1', cmdId);
      expect(stored?.status).toBe('indeterminate');
      expect(stored?.anchor_cursor).toBe(120 + idx);
    }
    expect(buffer.hasPendingIndeterminate('runner-1', 'hub-408')).toBe(true);
    expect(buffer.getPendingAnchorRange('runner-1', 'hub-408')).toEqual({ earliest: 120, latest: 121 });

    recordTranslatedLocalExecuteReceipt({
      buffer,
      runnerId: 'runner-1',
      hubSessionId: 'hub-408',
      clientCmdId: 'cmd-pre-503',
      anchorCursor: 130,
      result: {
        handled: true,
        status: 503,
        body: { ok: false, local_direct: true, pre_delivery: true, error: 'daemon_starting' },
      },
    });
    expect(buffer.get('runner-1', 'cmd-pre-503')).toBeNull();
    recordTranslatedLocalExecuteReceipt({
      buffer,
      runnerId: 'runner-1',
      hubSessionId: 'hub-408',
      clientCmdId: 'cmd-pre-503',
      result: {
        handled: true,
        status: 200,
        body: { ok: true, local_direct: true, receipt: { client_cmd_id: 'cmd-pre-503', status: 'accepted' } },
      },
    });
    expect(buffer.get('runner-1', 'cmd-pre-503')?.status).toBe('accepted');
  });

  it('resolves pending indeterminate receipts on failed, succeeded, cancelled, and running frames and serves them via readSessionDirect', async () => {
    for (const targetStatus of ['failed', 'succeeded', 'cancelled', 'running'] as LocalReceiptStatus[]) {
      const buffer = new LocalCommandReceiptBuffer();
      const runnerId = 'runner-reconcile';
      const hubSessionId = `hub-${targetStatus}`;
      const cmdId = `cmd-${targetStatus}`;

      buffer.record({
        client_cmd_id: cmdId,
        hub_session_id: hubSessionId,
        runner_id: runnerId,
        status: 'indeterminate',
        anchor_cursor: 25,
      });

      const rawEvents = [
        {
          cursor: 26,
          payload: {
            type: 'receipt',
            receipt: {
              client_cmd_id: cmdId,
              hub_session_id: hubSessionId,
              status: targetStatus === 'cancelled' ? 'canceled' : targetStatus,
              ...(targetStatus === 'failed' ? { code: 'turn_failed', message: 'Tool crashed' } : {}),
            },
          },
        },
      ];

      const requestLocalApi: LocalApiRequester = async (_port, _method, path) => {
        if (path.startsWith('/api/events')) {
          return {
            ok: true,
            status: 200,
            json: { type: 'events', result: { events: rawEvents, cursor: 26, has_more: false } },
          };
        }
        return {
          ok: true,
          status: 200,
          json: {
            type: 'snapshot',
            result: {
              cursor: 26,
              sessions: [{ hub_session_id: hubSessionId, execution_state: targetStatus === 'running' ? 'running' : 'idle' }],
            },
          },
        };
      };

      await reconcilePendingLocalReceipts({
        requestLocalApi,
        receiptBuffer: buffer,
        port: 4391,
        runnerId,
        hubSessionId,
        lightCursor: 26,
      });

      expect(buffer.hasPendingIndeterminate(runnerId, hubSessionId)).toBe(false);
      expect(buffer.get(runnerId, cmdId)?.status).toBe(targetStatus);

      const page = await readSessionDirect({
        requestLocalApi,
        receiptBuffer: buffer,
        port: 4391,
        runnerId,
        hubSessionId,
        after: 0,
        commandId: cmdId,
      });
      expect(page.status).toBe(200);
      expect(page.body).toMatchObject({
        runnerId,
        hubSessionId,
        commandId: cmdId,
        status: targetStatus,
      });
      if (targetStatus === 'failed') {
        expect(page.body.code).toBe('turn_failed');
      }
    }
  });

  it('prevents hubless receipts scanned by Session A from hijacking Session B receipt ownership', async () => {
    const runnerId = 'runner-ownership-1';
    const cmdB = 'cmd-session-b-1';
    const rawEvents = [
      {
        cursor: 10,
        payload: {
          type: 'receipt',
          receipt: { client_cmd_id: cmdB, status: 'succeeded' },
        },
      },
    ];

    // Hubless receipts must keep hub_session_id empty rather than adopting caller cleanHub
    const extracted = extractReceiptsFromRawEvents(rawEvents, 'hub-A');
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({
      client_cmd_id: cmdB,
      hub_session_id: '',
      status: 'succeeded',
    });

    const buffer = new LocalCommandReceiptBuffer();
    buffer.record({
      client_cmd_id: cmdB,
      hub_session_id: 'hub-B',
      runner_id: runnerId,
      status: 'indeterminate',
    });

    // Explicit cross-session overwrite must be rejected
    expect(
      buffer.record({
        client_cmd_id: cmdB,
        hub_session_id: 'hub-A',
        runner_id: runnerId,
        status: 'succeeded',
      }),
    ).toBe(false);
    expect(buffer.get(runnerId, cmdB)?.hub_session_id).toBe('hub-B');
    expect(buffer.get(runnerId, cmdB)?.status).toBe('indeterminate');

    const requestLocalApi: LocalApiRequester = async (_port, _method, path) => {
      if (path.startsWith('/api/snapshot')) {
        return {
          ok: true,
          status: 200,
          json: {
            type: 'snapshot',
            result: {
              cursor: 10,
              sessions: [
                { hub_session_id: 'hub-A', execution_state: 'idle' },
                { hub_session_id: 'hub-B', execution_state: 'idle' },
              ],
            },
          },
        };
      }
      return {
        ok: true,
        status: 200,
        json: {
          type: 'events',
          result: { cursor: 10, has_more: false, events: rawEvents },
        },
      };
    };

    // Session A scans first and must not claim Session B's hubless receipt
    const pageA = await readSessionDirect({
      requestLocalApi,
      receiptBuffer: buffer,
      port: 4391,
      runnerId,
      hubSessionId: 'hub-A',
      after: 0,
    });
    expect(pageA.status).toBe(200);
    expect(buffer.listForSession(runnerId, 'hub-A')).toEqual([]);
    expect(buffer.get(runnerId, cmdB)?.hub_session_id).toBe('hub-B');
    expect(buffer.get(runnerId, cmdB)?.status).toBe('succeeded');

    // Session B resolves its receipt cleanly with HTTP 200 instead of 502 COMMAND_STATUS_UNAVAILABLE
    const pageB = await readSessionDirect({
      requestLocalApi,
      receiptBuffer: buffer,
      port: 4391,
      runnerId,
      hubSessionId: 'hub-B',
      after: 0,
      commandId: cmdB,
    });
    expect(pageB.status).toBe(200);
    expect(pageB.body).toMatchObject({
      runnerId,
      hubSessionId: 'hub-B',
      commandId: cmdB,
      status: 'succeeded',
    });
  });
});
