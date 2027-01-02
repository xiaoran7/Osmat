/**
 * Regression tests for write-side turn freshness and capability fences on
 * remote approval (`resolveApproval`) and question (`answerQuestion`) dispatch.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { dispatchRemoteCommandMock, triggerTactileFeedbackMock } = vi.hoisted(() => ({
  dispatchRemoteCommandMock: vi.fn(),
  triggerTactileFeedbackMock: vi.fn(),
}));

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  cursor: number;
}

let activeHarness: HookHarness | null = null;

function createHookHarness(): HookHarness {
  return { states: [], refs: [], cursor: 0 };
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!activeHarness) return actual.useState(initial);
      const harness = activeHarness;
      const idx = harness.cursor++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        harness.states[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(harness.states[idx] as T)
          : next;
      };
      return [harness.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      if (!activeHarness) return actual.useRef(initial);
      const harness = activeHarness;
      const idx = harness.cursor++;
      if (!harness.refs[idx]) harness.refs[idx] = { current: initial };
      return harness.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
    useEffect() {},
  };
});

vi.mock('../src/lib/agenthubRemoteClient', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/agenthubRemoteClient')>('../src/lib/agenthubRemoteClient');
  return { ...actual, dispatchRemoteCommand: dispatchRemoteCommandMock };
});

vi.mock('../src/utils/interactionPhysics', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/interactionPhysics')>('../src/utils/interactionPhysics');
  return { ...actual, triggerTactileFeedback: triggerTactileFeedbackMock };
});

import type {
  RemotePendingApproval,
  RemotePendingQuestion,
  RemoteRunnerInfo,
  RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import {
  clearApprovalCommandAttempts,
  clearQuestionCommandAttempts,
  getApprovalDispatchBlockReason,
  getQuestionDispatchBlockReason,
  interventionKey,
  isHostGenerationMismatch,
  mergeGlobalPendingApprovals,
  mergeGlobalPendingQuestions,
  MISSING_RUNNER_CONTEXT_TOAST_ZH,
  questionAttemptKey,
  questionKey,
  STALE_APPROVAL_TOAST_ZH,
  STALE_QUESTION_TOAST_ZH,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from '../src/state/agentHubFsm';
import { clearAllQuestionDrafts, getQuestionDraft, setQuestionDraft } from '../src/state/questionDraftStore';
import { useAgentHubActions } from '../src/state/useAgentHubActions';
import { createTimerBag } from '../src/state/ephemeralStores';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    name: 'Host',
    online: true,
    hostGeneration: 'gen-1',
    ...overrides,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    runnerName: 'Host',
    online: true,
    hubSessionId: 'hub-1',
    agent: 'codex',
    title: 'Session',
    status: 'running',
    executionState: 'running',
    controlConnected: true,
    hostGeneration: 'gen-1',
    currentTurnId: 'turn-2',
    ...overrides,
  };
}

function makeApproval(overrides: Partial<GlobalRemoteApproval> = {}): GlobalRemoteApproval {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    approvalId: 'ap-1',
    toolName: 'Bash',
    commandPreview: 'ls -la',
    hostGeneration: 'gen-1',
    turnId: 'turn-2',
    canApprove: true,
    canDecline: true,
    ...overrides,
  };
}

function makeQuestion(overrides: Partial<GlobalRemoteQuestion> = {}): GlobalRemoteQuestion {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    questionId: 'q-1',
    prompt: 'Proceed?',
    options: ['Yes', 'No'],
    hostGeneration: 'gen-1',
    turnId: 'turn-2',
    ...overrides,
  };
}

function mountActions(opts: {
  sessions?: RemoteSessionInfo[];
  runner?: RemoteRunnerInfo;
  runners?: RemoteRunnerInfo[];
  approvals?: Record<string, GlobalRemoteApproval>;
  questions?: Record<string, GlobalRemoteQuestion>;
} = {}) {
  const runner = opts.runner ?? makeRunner();
  const runnersList = opts.runners ?? [runner];
  const sessionsRef = { current: opts.sessions ?? [makeSession()] };
  let globalApprovals: Record<string, GlobalRemoteApproval> = opts.approvals ? { ...opts.approvals } : {};
  let globalQuestions: Record<string, GlobalRemoteQuestion> = opts.questions ? { ...opts.questions } : {};
  const refreshSnapshot = vi.fn(async () => {});
  const refreshActiveHistory = vi.fn(async () => {});
  const onToast = vi.fn();
  const timers = createTimerBag();
  const harness = createHookHarness();
  activeHarness = harness;
  const actions = useAgentHubActions({
    runners: runnersList,
    sessionsRef,
    navigationEpochRef: { current: 0 },
    activeSession: sessionsRef.current[0] ?? null,
    activeRunner: runnersList[0] ?? null,
    canonicalItems: [],
    optimisticPrompts: [],
    setOptimisticPrompts: vi.fn(),
    setSessions: vi.fn(),
    setActiveTarget: vi.fn(),
    setControlPhase: vi.fn(),
    setGlobalApprovals: (u) => { globalApprovals = typeof u === 'function' ? u(globalApprovals) : u; },
    setGlobalQuestions: (u) => { globalQuestions = typeof u === 'function' ? u(globalQuestions) : u; },
    refreshSnapshot,
    refreshActiveHistory,
    idempotencyRef: { current: createIdempotencyGuard(1200) },
    timersRef: { current: timers },
    onToastRef: { current: onToast },
  });
  activeHarness = null;
  return {
    actions,
    sessionsRef,
    getGlobalApprovals: () => globalApprovals,
    getGlobalQuestions: () => globalQuestions,
    refreshSnapshot,
    onToast,
    cleanup: () => timers.clearAll(),
  };
}

afterEach(() => {
  activeHarness = null;
  dispatchRemoteCommandMock.mockReset();
  triggerTactileFeedbackMock.mockReset();
  clearApprovalCommandAttempts();
  clearQuestionCommandAttempts();
  clearAllQuestionDrafts();
});

describe('approval and question write-side dispatch fences', () => {
  it('evaluates pure dispatch block reasons for capabilities, staleness, unhydrated sessions, and legacy frames', () => {
    const live = makeSession({ currentTurnId: 'turn-2', hostGeneration: 'gen-1', executionState: 'running' });

    expect(getApprovalDispatchBlockReason([live], 'runner-1', makeApproval({ canApprove: false }), true)).toBe('cannot_approve');
    expect(getApprovalDispatchBlockReason([live], 'runner-1', makeApproval({ canApprove: false }), false)).toBeNull();
    expect(getApprovalDispatchBlockReason([live], 'runner-1', makeApproval({ canDecline: false }), false)).toBe('cannot_decline');
    expect(getApprovalDispatchBlockReason([live], 'runner-1', makeApproval({ canDecline: false }), true)).toBeNull();

    expect(getApprovalDispatchBlockReason([live], 'runner-1', makeApproval({ turnId: 'turn-1' }), true)).toBe('stale');
    expect(getQuestionDispatchBlockReason([live], 'runner-1', makeQuestion({ turnId: 'turn-1' }))).toBe('stale');

    // Missing liveSession (unhydrated background session) must not false-positive.
    expect(getApprovalDispatchBlockReason([], 'runner-1', makeApproval({ turnId: 'turn-1' }), true)).toBeNull();
    expect(getQuestionDispatchBlockReason([], 'runner-1', makeQuestion({ turnId: 'turn-1' }))).toBeNull();

    // Legacy frames omitting turnId pass when active, but still block on idle/terminal/generation mismatch.
    expect(getApprovalDispatchBlockReason([live], 'runner-1', makeApproval({ turnId: undefined }), true)).toBeNull();
    expect(getQuestionDispatchBlockReason([live], 'runner-1', makeQuestion({ turnId: undefined }))).toBeNull();
    const idleSession = makeSession({ executionState: 'idle', currentTurnId: undefined });
    expect(getApprovalDispatchBlockReason([idleSession], 'runner-1', makeApproval({ turnId: undefined }), true)).toBe('stale');
    expect(getQuestionDispatchBlockReason([idleSession], 'runner-1', makeQuestion({ turnId: undefined }))).toBe('stale');
  });

  it('blocks stale turnId mismatch in resolveApproval and answerQuestion with 0 dispatches, local cleanup, and silent refresh', async () => {
    const staleApproval = makeApproval({ turnId: 'turn-1' });
    const staleQuestion = makeQuestion({ turnId: 'turn-1' });
    const approvalMapKey = interventionKey('runner-1', 'hub-1', 'ap-1');
    const questionMapKey = questionKey('runner-1', staleQuestion);
    const staleDraftKey = questionAttemptKey('runner-1', staleQuestion);
    const liveQuestion = makeQuestion({ turnId: 'turn-2' });
    const liveDraftKey = questionAttemptKey('runner-1', liveQuestion);

    setQuestionDraft(staleDraftKey, { picked: ['Yes'], custom: '', preferCustom: false });
    setQuestionDraft(liveDraftKey, { picked: ['No'], custom: 'keep live', preferCustom: true });

    const ctx = mountActions({
      sessions: [makeSession({ currentTurnId: 'turn-2', executionState: 'running' })],
      approvals: { [approvalMapKey]: staleApproval },
      questions: { [questionMapKey]: staleQuestion },
    });

    const approvalOutcome = await ctx.actions.resolveApproval(staleApproval as RemotePendingApproval, true, 'runner-1');
    const questionOutcome = await ctx.actions.answerQuestion(staleQuestion as RemotePendingQuestion, 'Yes', 'runner-1');

    expect(approvalOutcome).toBe(false);
    expect(questionOutcome).toBe('failed');
    expect(dispatchRemoteCommandMock).not.toHaveBeenCalled();
    expect(ctx.getGlobalApprovals()).toEqual({});
    expect(ctx.getGlobalQuestions()).toEqual({});
    expect(getQuestionDraft(staleDraftKey)).toBeUndefined();
    expect(getQuestionDraft(liveDraftKey)).toEqual({ picked: ['No'], custom: 'keep live', preferCustom: true });
    expect(ctx.refreshSnapshot).toHaveBeenCalledTimes(2);
    expect(ctx.refreshSnapshot).toHaveBeenNthCalledWith(1, { silent: true, forceHello: true });
    expect(ctx.refreshSnapshot).toHaveBeenNthCalledWith(2, { silent: true, forceHello: true });
    expect(ctx.onToast).toHaveBeenCalledTimes(2);
    ctx.cleanup();
  });

  it('rejects resolveApproval and answerQuestion when live session executionState is idle or terminal', async () => {
    for (const executionState of ['idle', 'completed', 'failed', 'cancelled', 'error'] as const) {
      const approval = makeApproval({ turnId: 'turn-2' });
      const question = makeQuestion({ turnId: 'turn-2' });
      const approvalMapKey = interventionKey('runner-1', 'hub-1', 'ap-1');
      const questionMapKey = questionKey('runner-1', question);
      const draftKey = questionAttemptKey('runner-1', question);
      setQuestionDraft(draftKey, { picked: ['Yes'], custom: '', preferCustom: false });

      const ctx = mountActions({
        sessions: [makeSession({ currentTurnId: 'turn-2', executionState })],
        approvals: { [approvalMapKey]: approval },
        questions: { [questionMapKey]: question },
      });

      expect(await ctx.actions.resolveApproval(approval as RemotePendingApproval, true, 'runner-1')).toBe(false);
      expect(await ctx.actions.answerQuestion(question as RemotePendingQuestion, 'Yes', 'runner-1')).toBe('failed');
      expect(dispatchRemoteCommandMock).not.toHaveBeenCalled();
      expect(ctx.getGlobalApprovals()).toEqual({});
      expect(ctx.getGlobalQuestions()).toEqual({});
      expect(getQuestionDraft(draftKey)).toBeUndefined();
      expect(ctx.refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
      ctx.cleanup();
    }
  });

  it('rejects disallowed canApprove/canDecline actions with 0 dispatches while preserving the live approval for the permitted action', async () => {
    const noApprove = makeApproval({ approvalId: 'ap-no-approve', canApprove: false, canDecline: true });
    const noDecline = makeApproval({ approvalId: 'ap-no-decline', canApprove: true, canDecline: false });
    const keyA = interventionKey('runner-1', 'hub-1', 'ap-no-approve');
    const keyB = interventionKey('runner-1', 'hub-1', 'ap-no-decline');
    const ctx = mountActions({
      sessions: [makeSession({ currentTurnId: 'turn-2', executionState: 'running' })],
      approvals: { [keyA]: noApprove, [keyB]: noDecline },
    });

    expect(await ctx.actions.resolveApproval(noApprove as RemotePendingApproval, true, 'runner-1')).toBe(false);
    expect(await ctx.actions.resolveApproval(noDecline as RemotePendingApproval, false, 'runner-1')).toBe(false);
    expect(dispatchRemoteCommandMock).not.toHaveBeenCalled();
    expect(ctx.getGlobalApprovals()[keyA]).toEqual(noApprove);
    expect(ctx.getGlobalApprovals()[keyB]).toEqual(noDecline);
    expect(ctx.refreshSnapshot).not.toHaveBeenCalled();

    // Permitted actions still proceed immediately because blocked calls did not acquire idempotency.
    dispatchRemoteCommandMock
      .mockResolvedValueOnce({ ok: true, data: { receipt: { status: 'accepted', result: { approval_id: 'ap-no-approve' } } } })
      .mockResolvedValueOnce({ ok: true, data: { receipt: { status: 'accepted', result: { approval_id: 'ap-no-decline' } } } });

    expect(await ctx.actions.resolveApproval(noApprove as RemotePendingApproval, false, 'runner-1')).toBe('confirmed');
    expect(await ctx.actions.resolveApproval(noDecline as RemotePendingApproval, true, 'runner-1')).toBe('confirmed');
    expect(dispatchRemoteCommandMock).toHaveBeenCalledTimes(2);
    ctx.cleanup();
  });

  it('allows valid live-turn, unhydrated-session, and legacy-turnId dispatches, and keeps active-turn question drafts on transient errors', async () => {
    const liveApproval = makeApproval({ turnId: 'turn-2' });
    const liveQuestion = makeQuestion({ turnId: 'turn-2' });
    const liveDraftKey = questionAttemptKey('runner-1', liveQuestion);
    setQuestionDraft(liveDraftKey, { picked: [], custom: 'keep on transient error', preferCustom: true });

    const ctx = mountActions({
      sessions: [makeSession({ currentTurnId: 'turn-2', executionState: 'running' })],
      approvals: { [interventionKey('runner-1', 'hub-1', 'ap-1')]: liveApproval },
      questions: { [questionKey('runner-1', liveQuestion)]: liveQuestion },
    });

    dispatchRemoteCommandMock
      .mockResolvedValueOnce({ ok: true, data: { receipt: { status: 'accepted', result: { approval_id: 'ap-1' } } } })
      .mockResolvedValueOnce({ ok: false, errorCode: 'network_error', error: 'temporary offline' });

    expect(await ctx.actions.resolveApproval(liveApproval as RemotePendingApproval, true, 'runner-1')).toBe('confirmed');
    expect(await ctx.actions.answerQuestion(liveQuestion as RemotePendingQuestion, 'keep on transient error', 'runner-1')).toBe('failed');
    expect(dispatchRemoteCommandMock).toHaveBeenCalledTimes(2);
    expect(getQuestionDraft(liveDraftKey)).toEqual({ picked: [], custom: 'keep on transient error', preferCustom: true });
    ctx.cleanup();

    // Unhydrated background session (absent from sessionsRef) and legacy missing turnId both pass through.
    const unhydratedCtx = mountActions({ sessions: [] });
    dispatchRemoteCommandMock
      .mockResolvedValueOnce({ ok: true, data: { receipt: { status: 'accepted', result: { approval_id: 'ap-bg' } } } })
      .mockResolvedValueOnce({ ok: true, data: { receipt: { status: 'accepted', result: { question_id: 'q-legacy' } } } });

    expect(await unhydratedCtx.actions.resolveApproval(
      makeApproval({ approvalId: 'ap-bg', turnId: 'turn-1' }) as RemotePendingApproval,
      true,
      'runner-1',
    )).toBe('confirmed');
    expect(await unhydratedCtx.actions.answerQuestion(
      makeQuestion({ questionId: 'q-legacy', turnId: undefined }) as RemotePendingQuestion,
      'Yes',
      'runner-1',
    )).toBe('confirmed');
    expect(dispatchRemoteCommandMock).toHaveBeenCalledTimes(4);
    unhydratedCtx.cleanup();
  });

  it('filters stale gen-1 approvals and questions during merge when runner.hostGeneration advances to gen-2 while preserving legacy frames', () => {
    expect(isHostGenerationMismatch('gen-2', 'gen-1')).toBe(true);
    expect(isHostGenerationMismatch('gen-2', 'gen-2')).toBe(false);
    expect(isHostGenerationMismatch('gen-2', undefined)).toBe(false);
    expect(isHostGenerationMismatch(undefined, 'gen-1')).toBe(false);
    expect(isHostGenerationMismatch('', 'gen-1')).toBe(false);

    const staleApp = makeApproval({ approvalId: 'ap-stale', hostGeneration: 'gen-1', turnId: 'turn-1' });
    const legacyApp = makeApproval({ approvalId: 'ap-legacy', hostGeneration: undefined, turnId: undefined });
    const liveApp = makeApproval({ approvalId: 'ap-live', hostGeneration: 'gen-2', turnId: 'turn-2' });
    const staleQ = makeQuestion({ questionId: 'q-stale', hostGeneration: 'gen-1', turnId: 'turn-1' });
    const legacyQ = makeQuestion({ questionId: 'q-legacy', hostGeneration: undefined, turnId: undefined });
    const liveQ = makeQuestion({ questionId: 'q-live', hostGeneration: 'gen-2', turnId: 'turn-2' });

    const approvalsMap: Record<string, GlobalRemoteApproval> = {
      [interventionKey('runner-1', 'hub-1', 'ap-stale')]: staleApp,
      [interventionKey('runner-1', 'hub-1', 'ap-legacy')]: legacyApp,
      [interventionKey('runner-1', 'hub-1', 'ap-live')]: liveApp,
    };
    const questionsMap: Record<string, GlobalRemoteQuestion> = {
      [questionKey('runner-1', staleQ)]: staleQ,
      [questionKey('runner-1', legacyQ)]: legacyQ,
      [questionKey('runner-1', liveQ)]: liveQ,
    };
    const target = { runnerId: 'runner-1', hubSessionId: 'hub-1' };
    const upgradedRunners = [makeRunner({ hostGeneration: 'gen-2' })];
    const staleSession = makeSession({ hostGeneration: 'gen-1', currentTurnId: 'turn-1', executionState: 'running' });
    const unsetGenSession = makeSession({ hostGeneration: undefined, currentTurnId: undefined, executionState: 'running' });

    // Even when session.hostGeneration is still gen-1 or unset, runner gen-2 filters gen-1 items
    // while keeping legacy items omitting hostGeneration.
    const mergedAppWithStaleSess = mergeGlobalPendingApprovals(
      approvalsMap, target, [staleApp, legacyApp], new Map(), [], [staleSession], upgradedRunners,
    );
    expect(mergedAppWithStaleSess.map((a) => a.approvalId)).toEqual(['ap-legacy']);

    const mergedAppWithUnsetSess = mergeGlobalPendingApprovals(
      approvalsMap, target, [staleApp, legacyApp, liveApp], new Map(), [], [unsetGenSession], upgradedRunners,
    );
    expect(mergedAppWithUnsetSess.map((a) => a.approvalId).sort()).toEqual(['ap-legacy', 'ap-live']);

    const mergedQWithStaleSess = mergeGlobalPendingQuestions(
      questionsMap, target, [staleQ, legacyQ], new Map(), [], [staleSession], upgradedRunners,
    );
    expect(mergedQWithStaleSess.map((q) => q.questionId)).toEqual(['q-legacy']);

    const mergedQWithUnsetSess = mergeGlobalPendingQuestions(
      questionsMap, target, [staleQ, legacyQ, liveQ], new Map(), [], [unsetGenSession], upgradedRunners,
    );
    expect(mergedQWithUnsetSess.map((q) => q.questionId).sort()).toEqual(['q-legacy', 'q-live']);

    // Also accepts ReadonlyMap<string, string> lookup directly.
    const mergedWithMap = mergeGlobalPendingApprovals(
      approvalsMap, target, [], new Map(), [], [], new Map([['runner-1', 'gen-2']]),
    );
    expect(mergedWithMap.map((a) => a.approvalId).sort()).toEqual(['ap-legacy', 'ap-live']);
  });

  it('evicts stale runner-generation cards in resolveApproval and answerQuestion with expired toasts and preserves other drafts', async () => {
    const staleApproval = makeApproval({ approvalId: 'ap-gen1', hostGeneration: 'gen-1', turnId: 'turn-1' });
    const staleQuestion = makeQuestion({ questionId: 'q-gen1', hostGeneration: 'gen-1', turnId: 'turn-1' });
    const liveQuestion = makeQuestion({ questionId: 'q-gen2', hostGeneration: 'gen-2', turnId: 'turn-2' });
    const appKey = interventionKey('runner-1', 'hub-1', 'ap-gen1');
    const qKey = questionKey('runner-1', staleQuestion);
    const staleDraftKey = questionAttemptKey('runner-1', staleQuestion);
    const liveDraftKey = questionAttemptKey('runner-1', liveQuestion);

    setQuestionDraft(staleDraftKey, { picked: ['Yes'], custom: 'stale', preferCustom: false });
    setQuestionDraft(liveDraftKey, { picked: ['No'], custom: 'keep live', preferCustom: true });

    const ctx = mountActions({
      runner: makeRunner({ hostGeneration: 'gen-2' }),
      sessions: [makeSession({ hostGeneration: 'gen-1', currentTurnId: 'turn-1', executionState: 'running' })],
      approvals: { [appKey]: staleApproval },
      questions: { [qKey]: staleQuestion },
    });

    expect(await ctx.actions.resolveApproval(staleApproval as RemotePendingApproval, true, 'runner-1')).toBe(false);
    expect(await ctx.actions.answerQuestion(staleQuestion as RemotePendingQuestion, 'Yes', 'runner-1')).toBe('failed');
    expect(dispatchRemoteCommandMock).not.toHaveBeenCalled();
    expect(ctx.getGlobalApprovals()).toEqual({});
    expect(ctx.getGlobalQuestions()).toEqual({});
    expect(getQuestionDraft(staleDraftKey)).toBeUndefined();
    expect(getQuestionDraft(liveDraftKey)).toEqual({ picked: ['No'], custom: 'keep live', preferCustom: true });
    expect(ctx.refreshSnapshot).toHaveBeenCalledTimes(2);
    expect(ctx.refreshSnapshot).toHaveBeenNthCalledWith(1, { silent: true, forceHello: true });
    expect(ctx.refreshSnapshot).toHaveBeenNthCalledWith(2, { silent: true, forceHello: true });
    expect(ctx.onToast).toHaveBeenNthCalledWith(1, STALE_APPROVAL_TOAST_ZH);
    expect(ctx.onToast).toHaveBeenNthCalledWith(2, STALE_QUESTION_TOAST_ZH);
    ctx.cleanup();
  });

  it('preserves question draft and emits missing-runner toast when runner is absent or hostGeneration is empty', async () => {
    const legacyApproval = makeApproval({ approvalId: 'ap-no-gen', hostGeneration: undefined });
    const legacyQuestion = makeQuestion({ questionId: 'q-no-gen', hostGeneration: undefined });
    const qMapKey = questionKey('runner-1', legacyQuestion);
    const draftKey = questionAttemptKey('runner-1', legacyQuestion);
    setQuestionDraft(draftKey, { picked: [], custom: 'keep during sync', preferCustom: true });

    // Case 1: runner absent from runners array and item has no hostGeneration.
    const absentCtx = mountActions({
      runners: [],
      sessions: [makeSession({ hostGeneration: undefined })],
      approvals: { [interventionKey('runner-1', 'hub-1', 'ap-no-gen')]: legacyApproval },
      questions: { [qMapKey]: legacyQuestion },
    });
    expect(await absentCtx.actions.resolveApproval(legacyApproval as RemotePendingApproval, true, 'runner-1')).toBe(false);
    expect(await absentCtx.actions.answerQuestion(legacyQuestion as RemotePendingQuestion, 'keep during sync', 'runner-1')).toBe('failed');
    expect(dispatchRemoteCommandMock).not.toHaveBeenCalled();
    expect(getQuestionDraft(draftKey)).toEqual({ picked: [], custom: 'keep during sync', preferCustom: true });
    expect(absentCtx.getGlobalQuestions()[qMapKey]).toEqual(legacyQuestion);
    expect(absentCtx.onToast).toHaveBeenNthCalledWith(1, MISSING_RUNNER_CONTEXT_TOAST_ZH);
    expect(absentCtx.onToast).toHaveBeenNthCalledWith(2, MISSING_RUNNER_CONTEXT_TOAST_ZH);
    absentCtx.cleanup();

    // Case 2: runner present with empty hostGeneration and item has no hostGeneration.
    const emptyGenCtx = mountActions({
      runner: makeRunner({ hostGeneration: '' }),
      sessions: [makeSession({ hostGeneration: '' })],
      questions: { [qMapKey]: legacyQuestion },
    });
    expect(await emptyGenCtx.actions.answerQuestion(legacyQuestion as RemotePendingQuestion, 'keep during sync', 'runner-1')).toBe('failed');
    expect(dispatchRemoteCommandMock).not.toHaveBeenCalled();
    expect(getQuestionDraft(draftKey)).toEqual({ picked: [], custom: 'keep during sync', preferCustom: true });
    expect(emptyGenCtx.getGlobalQuestions()[qMapKey]).toEqual(legacyQuestion);
    expect(emptyGenCtx.onToast).toHaveBeenCalledWith(MISSING_RUNNER_CONTEXT_TOAST_ZH);
    emptyGenCtx.cleanup();
  });

  it('keeps stuck stale-generation cards, wrong missing-runner toasts, and stale dispatches at 0/20 across deterministic N=20 trials', async () => {
    const TRIALS = 20;
    let visibleApprovalsInMerge = 0;
    let visibleQuestionsInMerge = 0;
    let stuckApprovalsAfterClick = 0;
    let stuckQuestionsAfterClick = 0;
    let wrongMissingRunnerToasts = 0;
    let missingExpiredToasts = 0;
    let wipedLiveDrafts = 0;

    for (let i = 0; i < TRIALS; i += 1) {
      const staleApp = makeApproval({ approvalId: `ap-${i}`, hostGeneration: 'gen-1', turnId: `t-${i}` });
      const staleQ = makeQuestion({ questionId: `q-${i}`, hostGeneration: 'gen-1', turnId: `t-${i}` });
      const liveQ = makeQuestion({ questionId: `q-live-${i}`, hostGeneration: 'gen-2', turnId: `t-live-${i}` });
      const appKey = interventionKey('runner-1', 'hub-1', staleApp.approvalId);
      const qKey = questionKey('runner-1', staleQ);
      const staleDraftKey = questionAttemptKey('runner-1', staleQ);
      const liveDraftKey = questionAttemptKey('runner-1', liveQ);

      setQuestionDraft(staleDraftKey, { picked: ['Yes'], custom: `stale-${i}`, preferCustom: false });
      setQuestionDraft(liveDraftKey, { picked: [], custom: `live-${i}`, preferCustom: true });

      const runnerGen2 = makeRunner({ hostGeneration: 'gen-2' });
      const sessionGen1 = makeSession({ hostGeneration: 'gen-1', currentTurnId: `t-${i}`, executionState: 'running' });
      const target = { runnerId: 'runner-1', hubSessionId: 'hub-1' };

      if (mergeGlobalPendingApprovals({ [appKey]: staleApp }, target, [staleApp], new Map(), [], [sessionGen1], [runnerGen2]).length > 0) {
        visibleApprovalsInMerge += 1;
      }
      if (mergeGlobalPendingQuestions({ [qKey]: staleQ }, target, [staleQ], new Map(), [], [sessionGen1], [runnerGen2]).length > 0) {
        visibleQuestionsInMerge += 1;
      }

      const ctx = mountActions({
        runner: runnerGen2,
        sessions: [sessionGen1],
        approvals: { [appKey]: staleApp },
        questions: { [qKey]: staleQ },
      });
      expect(await ctx.actions.resolveApproval(staleApp as RemotePendingApproval, true, 'runner-1')).toBe(false);
      expect(await ctx.actions.answerQuestion(staleQ as RemotePendingQuestion, 'Yes', 'runner-1')).toBe('failed');

      if (Object.keys(ctx.getGlobalApprovals()).length > 0) stuckApprovalsAfterClick += 1;
      if (Object.keys(ctx.getGlobalQuestions()).length > 0) stuckQuestionsAfterClick += 1;
      const toasts = ctx.onToast.mock.calls.map((c) => c[0]);
      if (toasts.includes(MISSING_RUNNER_CONTEXT_TOAST_ZH)) wrongMissingRunnerToasts += 1;
      if (!toasts.includes(STALE_APPROVAL_TOAST_ZH) || !toasts.includes(STALE_QUESTION_TOAST_ZH)) missingExpiredToasts += 1;
      if (!getQuestionDraft(liveDraftKey) || getQuestionDraft(staleDraftKey) !== undefined) wipedLiveDrafts += 1;
      ctx.cleanup();
    }

    expect(visibleApprovalsInMerge).toBe(0);
    expect(visibleQuestionsInMerge).toBe(0);
    expect(stuckApprovalsAfterClick).toBe(0);
    expect(stuckQuestionsAfterClick).toBe(0);
    expect(wrongMissingRunnerToasts).toBe(0);
    expect(missingExpiredToasts).toBe(0);
    expect(wipedLiveDrafts).toBe(0);
    expect(dispatchRemoteCommandMock).toHaveBeenCalledTimes(0);
  });
});
