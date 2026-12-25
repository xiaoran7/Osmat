/**
 * Regression tests for remote question attempt fencing, answerState projection,
 * question_resolved native fence matching, and tenant/endpoint cache resets.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteCommandRecord, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  applyGlobalStreamFrameToInterventions,
  clearApprovalCommandAttempts,
  clearQuestionCommandAttempts,
  interventionKey,
  mergeGlobalPendingApprovals,
  mergeGlobalPendingQuestions,
  questionAttemptKey,
  questionKey,
  rememberApprovalCommandAttempt,
  rememberQuestionCommandAttempt,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from '../src/state/agentHubFsm';
import { clearAllQuestionDrafts, getQuestionDraft, setQuestionDraft } from '../src/state/questionDraftStore';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import { resetRemoteConnectionCaches } from '../src/state/useAgentHubEndpoint';

function makeQuestion(overrides: Partial<GlobalRemoteQuestion> = {}): GlobalRemoteQuestion {
  return {
    runnerId: 'r1',
    hubSessionId: 'hub-1',
    questionId: 'q-1',
    hostGeneration: 'g1',
    turnId: 't1',
    prompt: 'Proceed with rollout?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    multiSelect: false,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<GlobalRemoteApproval> = {}): GlobalRemoteApproval {
  return {
    runnerId: 'r1',
    hubSessionId: 'hub-1',
    approvalId: 'ap-1',
    hostGeneration: 'g1',
    turnId: 't1',
    canApprove: true,
    canDecline: true,
    toolName: 'Bash',
    commandPreview: 'npm test',
    ...overrides,
  };
}

afterEach(() => {
  clearApprovalCommandAttempts();
  clearQuestionCommandAttempts();
  clearAllQuestionDrafts();
  vi.clearAllMocks();
});

describe('remote question attempt fencing, command projection, and reset cleanup', () => {
  it('does not hide a live Turn 2 question or wipe its draft on an unfenced Turn 1 answer_question receipt', () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-1' };
    const turn2 = makeQuestion({ hostGeneration: 'g1', turnId: 't2' });
    const qKey = questionKey('r1', turn2);
    const turn2DraftKey = questionAttemptKey('r1', turn2);
    setQuestionDraft(turn2DraftKey, { picked: [], custom: 'turn 2 in-progress draft', preferCustom: true });

    // Real Runner receipt shape: omits turn_id and host_generation.
    const unfencedTurn1Cmd = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-q-t1',
        command: { action: 'answer_question', question_id: 'q-1', answer: 'Yes' },
      },
      receipt: { status: 'accepted', result: { question_id: 'q-1', response_sent: true } },
    } as unknown as RemoteCommandRecord;

    // 1. Without local attempt record: both merge and SSE receipt fail closed and keep Turn 2 + draft intact.
    const mergedWithoutLocal = mergeGlobalPendingQuestions({ [qKey]: turn2 }, target, [turn2], new Map(), [unfencedTurn1Cmd]);
    expect(mergedWithoutLocal).toHaveLength(1);
    expect(mergedWithoutLocal[0]?.turnId).toBe('t2');
    expect(mergedWithoutLocal[0]?.answerState).toBeUndefined();

    let questions: Record<string, GlobalRemoteQuestion> = { [qKey]: turn2 };
    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: {
          receipt: {
            client_cmd_id: 'cmd-q-t1-other',
            status: 'accepted',
            hub_session_id: 'hub-1',
            host_generation: 'g1',
            result: { question_id: 'q-1', response_sent: true },
          },
        },
      },
      () => {},
      (u) => { questions = u(questions); },
      () => {},
    );
    expect(questions[qKey]?.turnId).toBe('t2');
    expect(getQuestionDraft(turn2DraftKey)).toEqual({ picked: [], custom: 'turn 2 in-progress draft', preferCustom: true });

    // 2. With Turn 1 attempt recorded locally: Turn 1 receipt still fences Turn 2 and preserves Turn 2 draft.
    rememberQuestionCommandAttempt('cmd-q-t1', {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      questionId: 'q-1',
      hostGeneration: 'g1',
      turnId: 't1',
    });
    const staleRejectedCmd: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-q-t1',
        command: { action: 'answer_question', question_id: 'q-1', answer: 'Yes' },
      },
      receipt: { status: 'rejected', code: 'command_rejected' },
    };
    const mergedWithLocalT1 = mergeGlobalPendingQuestions(
      { [qKey]: turn2 }, target, [turn2], new Map(), [unfencedTurn1Cmd, staleRejectedCmd],
    );
    expect(mergedWithLocalT1).toHaveLength(1);
    expect(mergedWithLocalT1[0]?.answerState).toBeUndefined();

    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: {
          receipt: {
            client_cmd_id: 'cmd-q-t1',
            status: 'accepted',
            hub_session_id: 'hub-1',
            result: { question_id: 'q-1', response_sent: true },
          },
        },
      },
      () => {},
      (u) => { questions = u(questions); },
      () => {},
    );
    expect(questions[qKey]?.turnId).toBe('t2');
    expect(getQuestionDraft(turn2DraftKey)).toEqual({ picked: [], custom: 'turn 2 in-progress draft', preferCustom: true });

    // 3. With Turn 2 attempt recorded locally: real turn-less Runner receipt confirms and clears Turn 2 + draft.
    rememberQuestionCommandAttempt('cmd-q-t2', {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      questionId: 'q-1',
      hostGeneration: 'g1',
      turnId: 't2',
    });
    const turn2AcceptedCmd = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-q-t2',
        command: { action: 'answer_question', question_id: 'q-1', answer: 'turn 2' },
      },
      receipt: { status: 'accepted', result: { question_id: 'q-1', response_sent: true } },
    } as unknown as RemoteCommandRecord;
    expect(mergeGlobalPendingQuestions({ [qKey]: turn2 }, target, [turn2], new Map(), [turn2AcceptedCmd])).toHaveLength(0);

    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: {
          receipt: {
            client_cmd_id: 'cmd-q-t2',
            status: 'accepted',
            hub_session_id: 'hub-1',
            result: { question_id: 'q-1', response_sent: true },
          },
        },
      },
      () => {},
      (u) => { questions = u(questions); },
      () => {},
    );
    expect(questions[qKey]).toBeUndefined();
    expect(getQuestionDraft(turn2DraftKey)).toBeUndefined();
  });

  it('fences question_resolved events using native.host_generation, native.turn_id, and native.turn.id', () => {
    const turn2 = makeQuestion({ hostGeneration: 'g2', turnId: 't2' });
    const qKey = questionKey('r1', turn2);
    const turn2DraftKey = questionAttemptKey('r1', turn2);
    setQuestionDraft(turn2DraftKey, { picked: ['Yes'], custom: '', preferCustom: false });
    let questions: Record<string, GlobalRemoteQuestion> = { [qKey]: turn2 };
    const setQuestions = (u: (prev: Record<string, GlobalRemoteQuestion>) => Record<string, GlobalRemoteQuestion>) => {
      questions = u(questions);
    };

    // Stale native.turn_id does not resolve Turn 2 or clear its draft.
    applyGlobalStreamFrameToInterventions(
      { runner_id: 'r1', payload: { event: { kind: 'question_resolved', hub_session_id: 'hub-1', question_id: 'q-1', host_generation: 'g2', turn_id: 't1' } } },
      () => {}, setQuestions, () => {},
    );
    expect(questions[qKey]?.turnId).toBe('t2');
    expect(getQuestionDraft(turn2DraftKey)).toBeDefined();

    // Stale native.turn.id does not resolve Turn 2 or clear its draft.
    applyGlobalStreamFrameToInterventions(
      { runner_id: 'r1', payload: { event: { kind: 'question_resolved', hub_session_id: 'hub-1', question_id: 'q-1', host_generation: 'g2', turn: { id: 't1' } } } },
      () => {}, setQuestions, () => {},
    );
    expect(questions[qKey]?.turnId).toBe('t2');
    expect(getQuestionDraft(turn2DraftKey)).toBeDefined();

    // Stale native.host_generation does not resolve Gen 2 or clear its draft.
    applyGlobalStreamFrameToInterventions(
      { runner_id: 'r1', payload: { event: { kind: 'question_resolved', hub_session_id: 'hub-1', question_id: 'q-1', host_generation: 'g1', turn_id: 't2' } } },
      () => {}, setQuestions, () => {},
    );
    expect(questions[qKey]?.hostGeneration).toBe('g2');
    expect(getQuestionDraft(turn2DraftKey)).toBeDefined();

    // Matching native.host_generation + native.turn_id resolves Turn 2 and clears its draft.
    applyGlobalStreamFrameToInterventions(
      { runner_id: 'r1', payload: { event: { kind: 'question_resolved', hub_session_id: 'hub-1', question_id: 'q-1', host_generation: 'g2', turn_id: 't2' } } },
      () => {}, setQuestions, () => {},
    );
    expect(questions[qKey]).toBeUndefined();
    expect(getQuestionDraft(turn2DraftKey)).toBeUndefined();
  });

  it('projects pending, failed, and rejected answerState onto GlobalRemoteQuestion when fences are confirmed', () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-1' };
    const q = makeQuestion({ hostGeneration: 'g1', turnId: 't2' });
    const qKey = questionKey('r1', q);
    const liveSession: RemoteSessionInfo = {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      title: 'Session 1',
      agent: 'codex',
      workspacePath: '/work',
      executionState: 'awaiting_question',
      controlConnected: true,
      hostGeneration: 'g1',
      currentTurnId: 't2',
      online: true,
    };

    rememberQuestionCommandAttempt('cmd-indet', {
      runnerId: 'r1', hubSessionId: 'hub-1', questionId: 'q-1', hostGeneration: 'g1', turnId: 't2',
    });
    const pendingCmd: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-indet',
        command: { action: 'answer_question', question_id: 'q-1', answer: 'Yes' },
      },
      receipt: { status: 'indeterminate' },
    };
    const projectedPending = mergeGlobalPendingQuestions({ [qKey]: q }, target, [q], new Map(), [pendingCmd], [liveSession]);
    expect(projectedPending[0]?.answerState).toEqual({ status: 'pending', clientCmdId: 'cmd-indet' });

    rememberQuestionCommandAttempt('cmd-rej', {
      runnerId: 'r1', hubSessionId: 'hub-1', questionId: 'q-1', hostGeneration: 'g1', turnId: 't2',
    });
    const rejectedCmd = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-rej',
        command: { action: 'answer_question', question_id: 'q-1', answer: 'Yes' },
      },
      receipt: { status: 'rejected', code: 'command_rejected', message: 'Invalid option' },
    } as unknown as RemoteCommandRecord;
    const projectedRejected = mergeGlobalPendingQuestions({ [qKey]: q }, target, [q], new Map(), [rejectedCmd], [liveSession]);
    expect(projectedRejected[0]?.answerState).toEqual({ status: 'rejected', clientCmdId: 'cmd-rej', error: 'Invalid option' });

    // Explicit turn_id on command/receipt also confirms fence without a local attempt entry.
    const failedCmd = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-fail',
        command: { action: 'answer_question', question_id: 'q-1', answer: 'Yes' },
      },
      receipt: { status: 'failed', error: 'Transport timeout', result: { turn: { id: 't2' } } },
    } as unknown as RemoteCommandRecord;
    const projectedFailed = mergeGlobalPendingQuestions({ [qKey]: q }, target, [q], new Map(), [failedCmd], [liveSession]);
    expect(projectedFailed[0]?.answerState).toEqual({ status: 'failed', clientCmdId: 'cmd-fail', error: 'Transport timeout' });

    // Conflicting generation fence is skipped and does not project onto current question.
    const staleGenRejected = {
      ...rejectedCmd,
      command: { ...rejectedCmd.command, host_generation: 'g0', client_cmd_id: 'cmd-old-gen' },
    } as RemoteCommandRecord;
    const afterStaleGen = mergeGlobalPendingQuestions({ [qKey]: q }, target, [q], new Map(), [staleGenRejected], [liveSession]);
    expect(afterStaleGen[0]?.answerState).toBeUndefined();
  });

  it('does not project stale turn-less pending, rejected, or failed commands onto a reused questionId after reload/reset', () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-1' };
    const newQ = makeQuestion({ questionId: 'same', hostGeneration: 'g1', turnId: 'new' });
    const qKey = questionKey('r1', newQ);

    // Simulate reload / connection reset where local attempt map is empty.
    clearQuestionCommandAttempts();

    const oldPendingNoReceipt = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'old-pending',
        command: { action: 'answer_question', question_id: 'same', answer: 'Old' },
      },
      receipt: null,
    } as unknown as RemoteCommandRecord;
    const oldIndeterminate: RemoteCommandRecord = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'old-indet',
        command: { action: 'answer_question', question_id: 'same', answer: 'Old' },
      },
      receipt: { status: 'indeterminate' },
    };
    const oldRejected = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'old-rej',
        command: { action: 'answer_question', question_id: 'same', answer: 'Old' },
      },
      receipt: { status: 'rejected', code: 'command_rejected', message: 'Stale rejected' },
    } as unknown as RemoteCommandRecord;
    const oldFailed = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'old-fail',
        command: { action: 'answer_question', question_id: 'same', answer: 'Old' },
      },
      receipt: { status: 'failed', error: 'Stale failed' },
    } as unknown as RemoteCommandRecord;
    const missingGenWithMatchingTurn = {
      command: {
        hub_session_id: 'hub-1',
        client_cmd_id: 'missing-gen',
        command: { action: 'answer_question', question_id: 'same', answer: 'Old' },
      },
      receipt: { status: 'rejected', result: { turn: { id: 'new' } } },
    } as unknown as RemoteCommandRecord;

    for (const staleCmd of [oldPendingNoReceipt, oldIndeterminate, oldRejected, oldFailed, missingGenWithMatchingTurn]) {
      const merged = mergeGlobalPendingQuestions({ [qKey]: newQ }, target, [newQ], new Map(), [staleCmd]);
      expect(merged).toHaveLength(1);
      expect(merged[0]?.turnId).toBe('new');
      expect(merged[0]?.answerState).toBeUndefined();
    }

    // Confirmed new-turn attempt still projects and is not clobbered by trailing unconfirmed old commands.
    rememberQuestionCommandAttempt('cmd-new', {
      runnerId: 'r1', hubSessionId: 'hub-1', questionId: 'same', hostGeneration: 'g1', turnId: 'new',
    });
    const confirmedNewRejected = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-new',
        command: { action: 'answer_question', question_id: 'same', answer: 'New' },
      },
      receipt: { status: 'rejected', message: 'Rejected on new turn' },
    } as unknown as RemoteCommandRecord;
    const combined = mergeGlobalPendingQuestions(
      { [qKey]: newQ }, target, [newQ], new Map(), [oldPendingNoReceipt, confirmedNewRejected, oldIndeterminate],
    );
    expect(combined).toHaveLength(1);
    expect(combined[0]?.answerState).toEqual({ status: 'rejected', clientCmdId: 'cmd-new', error: 'Rejected on new turn' });
  });

  it('clears both approval and question command-attempt maps on clearPlatformTenantCaches and resetRemoteConnectionCaches', () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-1' };
    const ap = makeApproval({ hostGeneration: 'g1', turnId: 't2' });
    const q = makeQuestion({ hostGeneration: 'g1', turnId: 't2' });
    const apKey = interventionKey('r1', 'hub-1', 'ap-1');
    const qKey = questionKey('r1', q);

    const apCmd = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-ap-reset',
        command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      },
      receipt: { status: 'accepted', result: { approval_id: 'ap-1', response_sent: true } },
    } as unknown as RemoteCommandRecord;
    const qCmd = {
      command: {
        hub_session_id: 'hub-1',
        host_generation: 'g1',
        client_cmd_id: 'cmd-q-reset',
        command: { action: 'answer_question', question_id: 'q-1', answer: 'Yes' },
      },
      receipt: { status: 'accepted', result: { question_id: 'q-1', response_sent: true } },
    } as unknown as RemoteCommandRecord;

    for (const resetFn of [clearPlatformTenantCaches, resetRemoteConnectionCaches]) {
      rememberApprovalCommandAttempt('cmd-ap-reset', {
        runnerId: 'r1', hubSessionId: 'hub-1', approvalId: 'ap-1', hostGeneration: 'g1', turnId: 't2',
      });
      rememberQuestionCommandAttempt('cmd-q-reset', {
        runnerId: 'r1', hubSessionId: 'hub-1', questionId: 'q-1', hostGeneration: 'g1', turnId: 't2',
      });
      // Before reset, recorded turn-2 attempts confirm and clear both interventions.
      expect(mergeGlobalPendingApprovals({ [apKey]: ap }, target, [ap], new Map(), [apCmd])).toHaveLength(0);
      expect(mergeGlobalPendingQuestions({ [qKey]: q }, target, [q], new Map(), [qCmd])).toHaveLength(0);

      // After reset, both maps are cleared so turn-less receipts fail closed again.
      resetFn();
      expect(mergeGlobalPendingApprovals({ [apKey]: ap }, target, [ap], new Map(), [apCmd])).toHaveLength(1);
      expect(mergeGlobalPendingQuestions({ [qKey]: q }, target, [q], new Map(), [qCmd])).toHaveLength(1);
    }
  });
});
