/**
 * Osmat — Regression tests for spent `client_cmd_id` rotation after terminal failures
 * and safe pinning across indeterminate-then-pre-delivery or mismatched-receipt failures.
 * Author: Tanner
 */
import { afterEach, describe, expect, it } from 'vitest';
import { classifyRemoteCommandResult, hasTerminalCommandReceipt } from '../src/lib/remoteCommandRetry';
import {
  clearAllQuestionDrafts,
  getOrCreateQuestionCmdId,
  getQuestionCommandMeta,
  getQuestionDraft,
  setQuestionDraft,
  settleQuestionDispatch,
} from '../src/state/questionDraftStore';

afterEach(() => {
  clearAllQuestionDrafts();
});

describe('hasTerminalCommandReceipt shared classification', () => {
  it.each(['cancelled', 'canceled'])('handles matching %s receipts for approvals and questions', (status) => {
    const attemptKey = JSON.stringify(['r1', 'hub-1', 'q-cancel', 'g1', 't1']);
    const firstId = getOrCreateQuestionCmdId(attemptKey, 'Yes', () => 'cmd-1');
    settleQuestionDispatch(attemptKey, { ok: false, errorCode: 'indeterminate' });
    const dispatch = (action: string, clientCmdId: string) => classifyRemoteCommandResult({
      result: { ok: true, status: 200, data: { receipt: { status, client_cmd_id: clientCmdId } } },
      command: { action, question_id: 'q-cancel', approval_id: 'a-cancel' },
      hubSessionId: 'hub-1',
      clientCmdId: firstId,
      deliveredQuestionId: () => undefined,
    });
    expect(dispatch('resolve_approval', firstId)).toMatchObject({ ok: false, outcome: 'failed' });
    const foreign = dispatch('answer_question', 'other');
    expect(settleQuestionDispatch(attemptKey, foreign).outcome).toBe('pending');
    expect(getOrCreateQuestionCmdId(attemptKey, 'Yes', () => 'too-early')).toBe(firstId);
    const answer = dispatch('answer_question', firstId);
    expect(settleQuestionDispatch(attemptKey, answer).outcome).toBe('failed');
    expect(getOrCreateQuestionCmdId(attemptKey, 'Yes', () => 'cmd-2')).toBe('cmd-2');
  });

  it('treats rejected, failed, and accepted+response_sent:false as terminal only when client_cmd_id matches or is omitted', () => {
    expect(
      hasTerminalCommandReceipt(
        { data: { receipt: { status: 'rejected', client_cmd_id: 'cmd-1' } } },
        'cmd-1',
      ),
    ).toBe(true);
    expect(
      hasTerminalCommandReceipt(
        { errorPayload: { receipt: { status: 'failed', client_cmd_id: 'cmd-1' } } },
        'cmd-1',
      ),
    ).toBe(true);
    expect(
      hasTerminalCommandReceipt(
        { data: { receipt: { status: 'accepted', client_cmd_id: 'cmd-1', result: { response_sent: false } } } },
        'cmd-1',
      ),
    ).toBe(true);
    expect(
      hasTerminalCommandReceipt(
        { errorPayload: { receipt: { status: 'accepted', result: { response_sent: false } } } },
        'cmd-1',
      ),
    ).toBe(true);

    // Mismatched client_cmd_id is never treated as terminal for the active command
    expect(
      hasTerminalCommandReceipt(
        { data: { receipt: { status: 'rejected', client_cmd_id: 'cmd-other' } } },
        'cmd-1',
      ),
    ).toBe(false);
    expect(
      hasTerminalCommandReceipt(
        { data: { receipt: { status: 'accepted', client_cmd_id: 'cmd-other', result: { response_sent: false } } } },
        'cmd-1',
      ),
    ).toBe(false);

    // Non-terminal receipts return false
    expect(
      hasTerminalCommandReceipt(
        { data: { receipt: { status: 'accepted', client_cmd_id: 'cmd-1', result: { response_sent: true } } } },
        'cmd-1',
      ),
    ).toBe(false);
    expect(
      hasTerminalCommandReceipt(
        { data: { receipt: { status: 'indeterminate', client_cmd_id: 'cmd-1' } } },
        'cmd-1',
      ),
    ).toBe(false);
    expect(hasTerminalCommandReceipt({ data: null, errorPayload: null }, 'cmd-1')).toBe(false);
  });
});

describe('Question clientCmdId pinning and rotation across indeterminate and terminal failures', () => {
  it.each(['command_outcome_unknown', 'indeterminate', 'question_unconfirmed'] as const)(
    'keeps clientCmdId pinned when a pre-delivery error follows %s without a terminal receipt',
    (pendingErrorCode) => {
      let seq = 0;
      const makeId = () => `cmd-q-${++seq}`;
      const attemptKey = JSON.stringify(['r1', 'hub-1', `q-pin-${pendingErrorCode}`, 'g1', 't1']);
      const draft = { picked: ['Yes'], custom: 'keep me', preferCustom: true };
      setQuestionDraft(attemptKey, draft);

      const firstId = getOrCreateQuestionCmdId(attemptKey, 'keep me', makeId);
      const pending = settleQuestionDispatch(attemptKey, { ok: false, errorCode: pendingErrorCode });
      expect(pending.outcome).toBe('pending');
      expect(getQuestionCommandMeta(attemptKey)).toMatchObject({
        clientCmdId: firstId,
        terminalFailure: false,
        pendingAttempt: true,
      });

      // Pre-delivery error (e.g. runner_offline) without terminal receipt must keep clientCmdId pinned
      const offline = settleQuestionDispatch(attemptKey, { ok: false, data: null, errorCode: 'runner_offline' });
      expect(offline.outcome).toBe('failed');
      expect(getQuestionCommandMeta(attemptKey)).toMatchObject({
        clientCmdId: firstId,
        terminalFailure: false,
        pendingAttempt: true,
      });
      expect(getOrCreateQuestionCmdId(attemptKey, 'keep me', makeId)).toBe(firstId);
      expect(getQuestionDraft(attemptKey)).toEqual(draft);
      expect(seq).toBe(1);
    },
  );

  it('keeps clientCmdId pinned when a terminal receipt carries a mismatched client_cmd_id', () => {
    let seq = 0;
    const makeId = () => `cmd-q-mismatch-${++seq}`;
    const attemptKey = JSON.stringify(['r1', 'hub-1', 'q-mismatch', 'g1', 't1']);
    const draft = { picked: [], custom: 'same answer', preferCustom: true };
    setQuestionDraft(attemptKey, draft);

    const firstId = getOrCreateQuestionCmdId(attemptKey, 'same answer', makeId);
    settleQuestionDispatch(attemptKey, { ok: false, errorCode: 'indeterminate' });

    // Foreign rejected receipt
    const foreignRejected = settleQuestionDispatch(attemptKey, {
      ok: false,
      errorCode: 'command_rejected',
      errorPayload: { receipt: { status: 'rejected', client_cmd_id: 'foreign-cmd' } },
    });
    expect(foreignRejected.outcome).toBe('failed');
    expect(getQuestionCommandMeta(attemptKey)?.terminalFailure).toBe(false);
    expect(getOrCreateQuestionCmdId(attemptKey, 'same answer', makeId)).toBe(firstId);

    // Foreign accepted + response_sent:false receipt
    const foreignDropped = settleQuestionDispatch(attemptKey, {
      ok: false,
      errorCode: 'command_rejected',
      data: { receipt: { status: 'accepted', client_cmd_id: 'foreign-cmd', result: { response_sent: false } } },
    });
    expect(foreignDropped.outcome).toBe('failed');
    expect(getQuestionCommandMeta(attemptKey)?.terminalFailure).toBe(false);
    expect(getOrCreateQuestionCmdId(attemptKey, 'same answer', makeId)).toBe(firstId);
    expect(getQuestionDraft(attemptKey)).toEqual(draft);
    expect(seq).toBe(1);
  });

  it.each([
    {
      label: 'rejected via errorPayload',
      makeRes: (id: string) => ({
        ok: false,
        errorCode: 'command_rejected',
        errorPayload: { receipt: { status: 'rejected', client_cmd_id: id } },
      }),
    },
    {
      label: 'failed via data.receipt',
      makeRes: (id: string) => ({
        ok: false,
        errorCode: 'command_failed',
        data: { receipt: { status: 'failed', client_cmd_id: id } },
      }),
    },
    {
      label: 'accepted with response_sent:false via data.receipt',
      makeRes: (id: string) => ({
        ok: false,
        errorCode: 'command_rejected',
        data: { receipt: { status: 'accepted', client_cmd_id: id, result: { response_sent: false } } },
      }),
    },
  ])('rotates clientCmdId for an unchanged answer after pending attempt receives matching $label', ({ makeRes }) => {
    let seq = 0;
    const makeId = () => `cmd-q-rot-${++seq}`;
    const attemptKey = JSON.stringify(['r1', 'hub-1', 'q-rot', 'g1', 't1']);
    const draft = { picked: ['Prod'], custom: 'deploy now', preferCustom: true };
    setQuestionDraft(attemptKey, draft);

    const firstId = getOrCreateQuestionCmdId(attemptKey, 'deploy now', makeId);
    settleQuestionDispatch(attemptKey, { ok: false, errorCode: 'command_outcome_unknown' });
    expect(getOrCreateQuestionCmdId(attemptKey, 'deploy now', makeId)).toBe(firstId);

    const terminal = settleQuestionDispatch(attemptKey, makeRes(firstId));
    expect(terminal.outcome).toBe('failed');
    expect(getQuestionCommandMeta(attemptKey)).toMatchObject({
      clientCmdId: firstId,
      terminalFailure: true,
      pendingAttempt: false,
    });
    expect(getQuestionDraft(attemptKey)).toEqual(draft);

    // Retrying the exact same unchanged answer must mint a fresh client_cmd_id
    const secondId = getOrCreateQuestionCmdId(attemptKey, 'deploy now', makeId);
    expect(secondId).not.toBe(firstId);
    expect(getQuestionCommandMeta(attemptKey)).toMatchObject({
      clientCmdId: secondId,
      terminalFailure: false,
      pendingAttempt: false,
    });
    expect(getQuestionDraft(attemptKey)).toEqual(draft);
  });

  it('rotates clientCmdId immediately after a first-attempt failure without prior pending attempt while preserving draft', () => {
    let seq = 0;
    const makeId = () => `cmd-q-first-${++seq}`;
    const attemptKey = JSON.stringify(['r1', 'hub-1', 'q-first-fail', 'g1', 't1']);
    const draft = { picked: ['Option A'], custom: '', preferCustom: false };
    setQuestionDraft(attemptKey, draft);

    const firstId = getOrCreateQuestionCmdId(attemptKey, 'Option A', makeId);
    const failed = settleQuestionDispatch(attemptKey, { ok: false, data: null, errorCode: 'runner_offline' });
    expect(failed.outcome).toBe('failed');
    expect(getQuestionCommandMeta(attemptKey)?.terminalFailure).toBe(true);
    expect(getQuestionDraft(attemptKey)).toEqual(draft);

    const secondId = getOrCreateQuestionCmdId(attemptKey, 'Option A', makeId);
    expect(secondId).not.toBe(firstId);
    expect(getQuestionDraft(attemptKey)).toEqual(draft);
  });
});
