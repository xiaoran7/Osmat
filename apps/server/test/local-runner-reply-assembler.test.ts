/**
 * Unit tests for local-direct reply assembler event state inference and
 * `readSessionDirect` fallback state derivation (`local-runner-reply-assembler.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  LocalCommandReceiptBuffer,
  readSessionDirect,
  type LocalApiRequester,
  type LocalApiResponse,
} from '../src/local-runner-readback.js';
import { collectRepliesAndLatestState } from '../src/local-runner-reply-assembler.js';

function makeEventFrame(cursor: number, kind: string, hubSessionId = 'hub_s1') {
  return {
    cursor,
    payload: {
      type: 'event',
      event: {
        kind,
        hub_session_id: hubSessionId,
      },
    },
  };
}

function makeDirectRequester(options: {
  events: Array<{ cursor: number; payload: Record<string, unknown> }>;
  snapshotResponse: LocalApiResponse;
}): LocalApiRequester {
  return async (_port, _method, path) => {
    if (path.startsWith('/api/events')) {
      const latestCursor = options.events.at(-1)?.cursor ?? 0;
      return {
        ok: true,
        status: 200,
        json: {
          type: 'events',
          result: {
            cursor: latestCursor,
            has_more: false,
            events: options.events,
          },
        },
      };
    }
    if (path === '/api/snapshot') {
      return options.snapshotResponse;
    }
    return { ok: false, status: 404, json: null };
  };
}

describe('collectRepliesAndLatestState event state inference', () => {
  it('infers waiting_approval and waiting_question for canonical underscore events', () => {
    const approval = collectRepliesAndLatestState([
      makeEventFrame(1, 'turn/started'),
      makeEventFrame(2, 'approval_requested'),
    ]);
    expect(approval.inferredState).toBe('waiting_approval');

    const question = collectRepliesAndLatestState([
      makeEventFrame(1, 'turn/started'),
      makeEventFrame(2, 'question_requested'),
    ]);
    expect(question.inferredState).toBe('waiting_question');
  });

  it('recovers to running on approval_resolved and question_resolved, then idle on turn/completed', () => {
    const approvalResolved = collectRepliesAndLatestState([
      makeEventFrame(1, 'turn/started'),
      makeEventFrame(2, 'approval_requested'),
      makeEventFrame(3, 'approval_resolved'),
    ]);
    expect(approvalResolved.inferredState).toBe('running');

    const questionResolved = collectRepliesAndLatestState([
      makeEventFrame(1, 'turn/started'),
      makeEventFrame(2, 'question_requested'),
      makeEventFrame(3, 'question_resolved'),
    ]);
    expect(questionResolved.inferredState).toBe('running');

    const completed = collectRepliesAndLatestState([
      makeEventFrame(1, 'turn/started'),
      makeEventFrame(2, 'approval_requested'),
      makeEventFrame(3, 'approval_resolved'),
      makeEventFrame(4, 'turn/completed'),
    ]);
    expect(completed.inferredState).toBe('idle');
  });

  it('preserves legacy slash event names for approval and question transitions', () => {
    expect(
      collectRepliesAndLatestState([
        makeEventFrame(1, 'turn/started'),
        makeEventFrame(2, 'approval/requested'),
      ]).inferredState,
    ).toBe('waiting_approval');

    expect(
      collectRepliesAndLatestState([
        makeEventFrame(1, 'turn/started'),
        makeEventFrame(2, 'question/requested'),
      ]).inferredState,
    ).toBe('waiting_question');

    expect(
      collectRepliesAndLatestState([
        makeEventFrame(1, 'turn/started'),
        makeEventFrame(2, 'approval/requested'),
        makeEventFrame(3, 'approval/resolved'),
      ]).inferredState,
    ).toBe('running');

    expect(
      collectRepliesAndLatestState([
        makeEventFrame(1, 'turn/started'),
        makeEventFrame(2, 'question/requested'),
        makeEventFrame(3, 'question/resolved'),
      ]).inferredState,
    ).toBe('running');
  });
});

describe('readSessionDirect fallback state inference', () => {
  const runnerId = 'runner-local-1';
  const hubSessionId = 'hub_s1';

  function runReadSession(
    events: Array<{ cursor: number; payload: Record<string, unknown> }>,
    snapshotResponse: LocalApiResponse,
  ) {
    return readSessionDirect({
      requestLocalApi: makeDirectRequester({ events, snapshotResponse }),
      receiptBuffer: new LocalCommandReceiptBuffer(),
      port: 4399,
      runnerId,
      hubSessionId,
      after: 0,
    });
  }

  it('falls back to inferredState when snapshot binding omits execution_state', async () => {
    const snapshotWithoutState: LocalApiResponse = {
      ok: true,
      status: 200,
      json: {
        type: 'snapshot',
        result: {
          cursor: 2,
          sessions: [{ hub_session_id: hubSessionId, agent: 'codex' }],
        },
      },
    };

    const approvalRes = await runReadSession(
      [makeEventFrame(1, 'turn/started'), makeEventFrame(2, 'approval_requested')],
      snapshotWithoutState,
    );
    expect(approvalRes.status).toBe(200);
    expect(approvalRes.body.state).toBe('waiting_approval');

    const questionRes = await runReadSession(
      [makeEventFrame(1, 'turn/started'), makeEventFrame(2, 'question_requested')],
      snapshotWithoutState,
    );
    expect(questionRes.status).toBe(200);
    expect(questionRes.body.state).toBe('waiting_question');

    const resolvedRes = await runReadSession(
      [
        makeEventFrame(1, 'turn/started'),
        makeEventFrame(2, 'approval_requested'),
        makeEventFrame(3, 'approval_resolved'),
      ],
      snapshotWithoutState,
    );
    expect(resolvedRes.status).toBe(200);
    expect(resolvedRes.body.state).toBe('running');

    const completedRes = await runReadSession(
      [
        makeEventFrame(1, 'turn/started'),
        makeEventFrame(2, 'question_requested'),
        makeEventFrame(3, 'question_resolved'),
        makeEventFrame(4, 'turn/completed'),
      ],
      snapshotWithoutState,
    );
    expect(completedRes.status).toBe(200);
    expect(completedRes.body.state).toBe('idle');
  });

  it('falls back to inferredState when /api/snapshot returns 503', async () => {
    const snapshotUnavailable: LocalApiResponse = {
      ok: false,
      status: 503,
      json: { ok: false, error: 'snapshot_unavailable' },
    };

    const approvalRes = await runReadSession(
      [makeEventFrame(1, 'turn/started'), makeEventFrame(2, 'approval_requested')],
      snapshotUnavailable,
    );
    expect(approvalRes.status).toBe(200);
    expect(approvalRes.body.state).toBe('waiting_approval');

    const questionRes = await runReadSession(
      [makeEventFrame(1, 'turn/started'), makeEventFrame(2, 'question_requested')],
      snapshotUnavailable,
    );
    expect(questionRes.status).toBe(200);
    expect(questionRes.body.state).toBe('waiting_question');

    const resolvedRes = await runReadSession(
      [
        makeEventFrame(1, 'turn/started'),
        makeEventFrame(2, 'question_requested'),
        makeEventFrame(3, 'question_resolved'),
      ],
      snapshotUnavailable,
    );
    expect(resolvedRes.status).toBe(200);
    expect(resolvedRes.body.state).toBe('running');
  });

  it('keeps authoritative snapshot binding.execution_state priority over inferredState', async () => {
    const res = await runReadSession(
      [
        makeEventFrame(1, 'turn/started'),
        makeEventFrame(2, 'approval_requested'),
        makeEventFrame(3, 'approval_resolved'),
      ],
      {
        ok: true,
        status: 200,
        json: {
          type: 'snapshot',
          result: {
            cursor: 3,
            sessions: [{ hub_session_id: hubSessionId, agent: 'codex', execution_state: 'waiting_approval' }],
          },
        },
      },
    );
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('waiting_approval');
  });
});

describe('collectRepliesAndLatestState interleaved cursor monotonicity', () => {
  it('keeps emitted cursors non-decreasing when interleaved item deltas and completions update an earlier itemId', () => {
    const interleavedDeltas = collectRepliesAndLatestState([
      {
        cursor: 10,
        payload: {
          type: 'event',
          event: { kind: 'item/agentMessage/delta', params: { itemId: 'item-A', delta: 'Hello ' } },
        },
      },
      {
        cursor: 11,
        payload: {
          type: 'event',
          event: { kind: 'item/agentMessage/delta', params: { itemId: 'item-B', delta: 'World' } },
        },
      },
      {
        cursor: 12,
        payload: {
          type: 'event',
          event: { kind: 'item/agentMessage/delta', params: { itemId: 'item-A', delta: 'again' } },
        },
      },
    ]);
    expect(interleavedDeltas.replies).toEqual([
      { cursor: 11, text: 'World', itemId: 'item-B' },
      { cursor: 12, text: 'Hello again', itemId: 'item-A' },
    ]);

    const withCompletion = collectRepliesAndLatestState([
      {
        cursor: 10,
        payload: {
          type: 'event',
          event: { kind: 'item/agentMessage/delta', params: { itemId: 'item-A', delta: 'Hello ' } },
        },
      },
      {
        cursor: 11,
        payload: {
          type: 'event',
          event: { kind: 'item/agentMessage/delta', params: { itemId: 'item-B', delta: 'World' } },
        },
      },
      {
        cursor: 12,
        payload: {
          type: 'event',
          event: { kind: 'item/agentMessage/delta', params: { itemId: 'item-A', delta: 'again' } },
        },
      },
      {
        cursor: 13,
        payload: {
          type: 'event',
          event: {
            kind: 'item/completed',
            params: { item: { id: 'item-B', type: 'agentMessage', text: 'World!' } },
          },
        },
      },
    ]);
    expect(withCompletion.replies).toEqual([
      { cursor: 12, text: 'Hello again', itemId: 'item-A' },
      { cursor: 13, text: 'World!', itemId: 'item-B' },
    ]);
  });
});
