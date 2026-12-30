import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { dispatchRemoteCommand } from '../src/lib/agenthubRemoteClient';
import { foldRemoteEvents, type RemoteRunnerInfo, type RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { AgentHubQuestionCard } from '../src/components/AgentHubQuestionCard';
import {
  applyGlobalStreamFrameToInterventions, extractInitialGlobalInterventions, mergeGlobalPendingQuestions,
  questionAttemptKey,
  type AgentHubControlPhase,
} from '../src/state/agentHubFsm';
import {
  clearAllQuestionDrafts, getQuestionCommandMeta, getQuestionDraft, pruneQuestionDraftsForRunners, setQuestionDraft,
  type QuestionAnswerOutcome,
} from '../src/state/questionDraftStore';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

afterEach(() => {
  clearAllQuestionDrafts();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const question = {
  questionId: 'same', hubSessionId: 'hub', turnId: 't', hostGeneration: 'gen',
  prompt: 'Which?', options: [], multiSelect: false,
};
const ready = { type: 'ready', pending_questions: [
  { question_id: 'same', hub_session_id: 'hub', turn_id: 't', host_generation: 'gen' },
] };

function setup(startPrompt = false, controlled = false) {
  const runners: RemoteRunnerInfo[] = ['a', 'b'].map(id => ({
    id, hostGeneration: 'gen', pendingQuestions: [question], online: true,
    workspaces: [], workspaceLabels: {}, remoteFsSupported: false, candidates: [],
  }));
  const active = { runnerId: 'a', hubSessionId: 'hub', hostGeneration: 'gen', controlConnected: controlled, agent: 'codex' } as RemoteSessionInfo;
  const state = { ...extractInitialGlobalInterventions(runners), phase: (controlled ? 'controlled' : 'readonly') as AgentHubControlPhase };
  const params: UseAgentHubActionsParams = {
    activeSession: active, activeRunner: runners[0]!, runners, sessionsRef: { current: [active] },
    navigationEpochRef: { current: 1 }, canonicalItems: [], optimisticPrompts: [],
    setOptimisticPrompts: vi.fn(), setSessions: vi.fn(), setActiveTarget: vi.fn(), setGlobalApprovals: vi.fn(),
    setControlPhase: change => { state.phase = typeof change === 'function' ? change(state.phase) : change; },
    setGlobalQuestions: change => { state.questions = typeof change === 'function' ? change(state.questions) : change; },
    refreshSnapshot: vi.fn(), refreshActiveHistory: vi.fn(), idempotencyRef: { current: createIdempotencyGuard() },
    timersRef: { current: { schedule: vi.fn(), clearAll: vi.fn() } },
    onToastRef: { current: vi.fn() },
  };
  let actions!: ReturnType<typeof useAgentHubActions>;
  let starting: Promise<boolean> | undefined;
  function Harness() {
    actions = useAgentHubActions(params);
    if (startPrompt && !starting) starting = actions.sendOptimisticPrompt('hello');
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  function stream(runner_id: string, payload: Record<string, unknown>) {
    applyGlobalStreamFrameToInterventions({ runner_id, payload }, vi.fn(), params.setGlobalQuestions, vi.fn());
  }
  return { state, params, actions, stream, starting };
}

it.each([
  ['accepted', false, false, 'failed'],
  ['accepted', undefined, false, 'pending'],
  ['failed', true, false, 'failed'],
  ['rejected', true, false, 'failed'],
  ['accepted', true, true, 'confirmed'],
] as const)('requires explicit delivery on HTTP, SSE and replay (%s, %s)', async (status, sent, delivered, expectedOutcome) => {
  const { state, params, actions, stream } = setup();
  const receipt = { status, result: { question_id: 'same', response_sent: sent, host_generation: 'gen', turn: { id: 't' } } };
  vi.stubGlobal('fetch', async () => Response.json({ receipt }));
  const questions = () => Object.values(state.questions).map(q => q.runnerId).sort();
  expect(await actions.answerQuestion(question, 'answer', 'b')).toBe(expectedOutcome);
  expect(questions()).toEqual(delivered ? ['a'] : ['a', 'b']);
  stream('b', ready);
  expect(mergeGlobalPendingQuestions(state.questions, params.activeSession, [question], new Map())).toHaveLength(2);
  const payload = { type: 'receipt', receipt };
  stream('a', payload);
  expect(questions()).toEqual(delivered ? ['b'] : ['a', 'b']);
  const events = [ready, payload].map((frame, cursor) => ({ cursor, runner_id: 'a', payload: frame }));
  expect(foldRemoteEvents(events, 'hub').pendingQuestions).toHaveLength(delivered ? 0 : 1);
  const command = { client_cmd_id: 'answer', host_generation: 'gen', hub_session_id: 'hub',
    command: { action: 'answer_question' as const, question_id: 'same', answer: 'answer' } };
  const replay = mergeGlobalPendingQuestions(state.questions, params.activeSession, [question], new Map(), [{ command, receipt }]);
  expect(replay.map(q => q.runnerId).sort()).toEqual(delivered ? ['b'] : ['a', 'b']);
});

it('keeps ambiguous Runner receipts pending and scopes native resolution to a single session', () => {
  const { state, stream } = setup();
  stream('a', { type: 'event', event: { kind: 'question_requested',
    question: { ...ready.pending_questions[0], hub_session_id: 'other' } } });
  const receipt = { status: 'accepted', result: { question_id: 'same', response_sent: true } };
  stream('a', { receipt });
  expect(Object.keys(state.questions)).toHaveLength(3);
  // Unfenced receipt omitting host_generation/turn_id fails closed against fenced questions.
  stream('a', { receipt: { ...receipt, hub_session_id: 'hub' } });
  expect(Object.values(state.questions)).toHaveLength(3);
  // Confirmed generation + turn fences resolve only the matching session.
  stream('a', { receipt: { ...receipt, hub_session_id: 'hub', host_generation: 'gen', turn_id: 't' } });
  expect(Object.values(state.questions)).toHaveLength(2);
  stream('a', { event: { kind: 'question_resolved', hub_session_id: 'other', question_id: 'same' } });
  expect(Object.values(state.questions)).toMatchObject([{ runnerId: 'b' }]);
});

it('waits for the turn start when interrupted immediately after sending', async () => {
  const start = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockReturnValueOnce(start.promise).mockResolvedValueOnce(Response.json({ receipt: { status: 'accepted' } }));
  vi.stubGlobal('fetch', fetch);
  const { actions, starting, state } = setup(true);
  expect(actions.startingTurn).toBe(true);
  const stop = actions.sendSessionCommand({ action: 'interrupt' }, '停止');
  expect(fetch).toHaveBeenCalledOnce();
  expect(state.phase).toBe('interrupting');
  start.resolve(Response.json({ receipt: { status: 'accepted', result: { turn: { id: 'new' } } } }));
  expect(await starting).toBe(true);
  expect(await stop).toBe(true);
  expect(JSON.parse(fetch.mock.calls[1]![1].body).command.action).toBe('interrupt');
});

it('isolates concurrent answers and ignores a late receipt after the question was replaced', async () => {
  const { actions, state, stream, params } = setup();
  const reply = Promise.withResolvers<Response>();
  const request = vi.fn(() => reply.promise.then(response => response.clone()));
  vi.stubGlobal('fetch', request);
  expect(await actions.answerQuestion({ ...question, hostGeneration: 'old' }, 'x', 'b')).toBe('failed');
  expect(params.refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
  const first = actions.answerQuestion(question, 'a', 'a');
  const second = actions.answerQuestion(question, 'b', 'b');
  stream('b', { ...ready, pending_questions: [{ ...ready.pending_questions[0], turn_id: 'new' }] });
  const receipt = { status: 'accepted', result: { question_id: 'same', response_sent: true } };
  stream('b', { receipt: { ...receipt, result: { ...receipt.result, turn_id: 't' } } });
  stream('b', { event: { kind: 'turn/completed', hub_session_id: 'hub', raw: { params: { turn: { id: 't' } } } } });
  reply.resolve(Response.json({ receipt }));
  expect(await Promise.all([first, second])).toEqual(['confirmed', 'confirmed']);
  expect(request).toHaveBeenCalledTimes(2);
  expect(Object.values(state.questions)).toMatchObject([{ runnerId: 'b', turnId: 'new' }]);
});

it.each(['interrupt', 'prompt'])('uses live control state on %s failure and ignores failures across A → B → A', async kind => {
  const startsControlled = kind === 'interrupt';
  const flipped = !startsControlled;
  const { actions, state, params } = setup(false, startsControlled);
  const fetchMock = vi.fn(async () => Response.json({ receipt: { status: 'failed' } }));
  vi.stubGlobal('fetch', fetchMock);
  const send = () => kind === 'interrupt' ? actions.sendSessionCommand({ action: 'interrupt' }, '停止') :
    actions.sendOptimisticPrompt('hello');
  const pending = send();
  params.sessionsRef.current = [{ ...params.activeSession!, controlConnected: flipped }];
  expect(await pending).toBe(false);
  expect(state.phase).toBe(flipped ? 'controlled' : 'readonly');
  params.sessionsRef.current = [{ ...params.activeSession!, controlConnected: startsControlled }];
  const late = send();
  params.sessionsRef.current = [{ ...params.activeSession!, controlConnected: flipped }];
  params.navigationEpochRef.current += 2;
  state.phase = startsControlled ? 'controlled' : 'readonly';
  expect(await late).toBe(false);
  expect(state.phase).toBe(startsControlled ? 'controlled' : 'readonly');
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('does not resurrect answered questions from activePendingQuestions and only enriches matching live entries', () => {
  const activeTarget = { runnerId: 'a', hubSessionId: 'hub' };
  expect(mergeGlobalPendingQuestions({}, activeTarget, [question], new Map())).toEqual([]);

  const liveKey = JSON.stringify(['a', 'hub', 'same']);
  const liveGlobal = { [liveKey]: { ...question, runnerId: 'a' } };
  const enriched = mergeGlobalPendingQuestions(
    liveGlobal,
    activeTarget,
    [{ ...question, header: 'Step 1' }],
    new Map([['a::hub', 'Session A']]),
  );
  expect(enriched).toEqual([{ ...question, runnerId: 'a', header: 'Step 1', sessionTitle: 'Session A' }]);

  const mismatchedTurn = mergeGlobalPendingQuestions(
    liveGlobal,
    activeTarget,
    [{ ...question, turnId: 'other-turn', header: 'Wrong' }, { ...question, hostGeneration: 'old-gen', header: 'Old' }],
    new Map(),
  );
  expect(mismatchedTurn).toEqual([{ ...question, runnerId: 'a', sessionTitle: undefined }]);
});

it('clears stale question_not_pending races with refresh, light haptic, and neutral toast', async () => {
  const performHaptic = vi.fn();
  vi.stubGlobal('window', {
    location: new URL('http://localhost/'), addEventListener: vi.fn(), OsmatAndroidBridge: { performHaptic },
  });
  vi.stubGlobal('fetch', async () => Response.json({ receipt: { status: 'rejected', code: 'question_not_pending' } }));

  const { state, params, actions } = setup();
  const attemptKey = questionAttemptKey('b', question);
  setQuestionDraft(attemptKey, { picked: ['Opt A'], custom: 'keep until resolved', preferCustom: true });
  expect(await actions.answerQuestion(question, 'answer', 'b')).toBe('already_resolved');
  expect(getQuestionDraft(attemptKey)).toBeUndefined();
  expect(Object.values(state.questions).map(q => q.runnerId)).toEqual(['a']);
  expect(performHaptic).toHaveBeenCalledWith('light');
  expect(params.onToastRef.current).toHaveBeenCalledWith('该提问已在其他端处理或已失效');

  const scheduleMock = params.timersRef.current.schedule as ReturnType<typeof vi.fn>;
  expect(scheduleMock).toHaveBeenCalledWith('question:b', expect.any(Function), 500);
  scheduleMock.mock.calls[0]![1]();
  expect(params.refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
  expect(params.refreshActiveHistory).toHaveBeenCalledWith(false, { background: true });
});

it.each([
  ['question_unconfirmed', () => Response.json({ receipt: { status: 'accepted', result: { question_id: 'same' } } }), 'pending', 'tick', true],
  ['command_outcome_unknown', () => new Response('boom', { status: 500 }), 'pending', 'tick', true],
  ['indeterminate', () => Response.json({ receipt: { status: 'indeterminate' } }), 'pending', 'tick', true],
  ['command_rejected', () => Response.json({ receipt: { status: 'rejected', code: 'command_rejected' } }), 'failed', 'reject', false],
] as const)('returns %s outcome and preserves question + draft state on %s', async (_kind, makeResponse, expectedOutcome, expectedHaptic, expectsRefresh) => {
  const performHaptic = vi.fn();
  vi.stubGlobal('window', {
    location: new URL('http://localhost/'), addEventListener: vi.fn(), OsmatAndroidBridge: { performHaptic },
  });
  vi.stubGlobal('fetch', async () => makeResponse());

  const { state, params, actions } = setup();
  const attemptKey = questionAttemptKey('b', question);
  setQuestionDraft(attemptKey, { picked: [], custom: 'draft answer', preferCustom: true });
  expect(await actions.answerQuestion(question, 'draft answer', 'b')).toBe(expectedOutcome);
  expect(getQuestionDraft(attemptKey)).toEqual({ picked: [], custom: 'draft answer', preferCustom: true });
  expect(Object.values(state.questions).map(q => q.runnerId).sort()).toEqual(['a', 'b']);
  expect(performHaptic).toHaveBeenCalledWith(expectedHaptic);
  const scheduleMock = params.timersRef.current.schedule as ReturnType<typeof vi.fn>;
  if (expectsRefresh) {
    expect(scheduleMock).toHaveBeenCalledWith('question:b', expect.any(Function), 500);
  } else {
    expect(scheduleMock).not.toHaveBeenCalled();
  }
});

it('preserves question drafts across unmount, session switch, and host_lost reconnect, and clears them on terminal resolution or reset', () => {
  const { state, stream, actions } = setup();
  const keyA = questionAttemptKey('a', question);
  const keyB = questionAttemptKey('b', question);
  setQuestionDraft(keyA, { picked: ['Prod'], custom: 'deploy carefully', preferCustom: true });
  setQuestionDraft(keyB, { picked: ['Staging'], custom: '', preferCustom: false });

  // Unmount / remount via SSR renders restores the store-backed draft without loss.
  const htmlBefore = renderToStaticMarkup(createElement(AgentHubQuestionCard, {
    question: { ...question, options: [{ label: 'Prod' }, { label: 'Dev' }] },
    busy: false,
    isEn: true,
    draft: getQuestionDraft(keyA),
    onDraftChange: next => setQuestionDraft(keyA, next),
    onAnswer: async () => 'confirmed',
  }));
  expect(htmlBefore).toContain('value="deploy carefully"');

  // host_lost deletes pendingQuestions for runner 'a' (triggering card unmount), but draft survives reconnect!
  stream('a', { type: 'host_lost' });
  expect(Object.values(state.questions).map(q => q.runnerId)).toEqual(['b']);
  expect(getQuestionDraft(keyA)).toEqual({ picked: ['Prod'], custom: 'deploy carefully', preferCustom: true });

  // Runner reconnects with same hostGeneration and question attempt -> draft is restored verbatim.
  stream('a', ready);
  const htmlAfterReconnect = renderToStaticMarkup(createElement(AgentHubQuestionCard, {
    question: { ...question, options: [{ label: 'Prod' }, { label: 'Dev' }] },
    busy: false,
    isEn: true,
    draft: getQuestionDraft(keyA),
    onDraftChange: next => setQuestionDraft(keyA, next),
    onAnswer: async () => 'confirmed',
  }));
  expect(htmlAfterReconnect).toContain('value="deploy carefully"');

  // question_resolved clears only the resolved attempt.
  stream('a', { type: 'event', event: { kind: 'question_resolved', hub_session_id: 'hub', question_id: 'same' } });
  expect(getQuestionDraft(keyA)).toBeUndefined();
  expect(getQuestionDraft(keyB)).toEqual({ picked: ['Staging'], custom: '', preferCustom: false });

  // turn/completed clears matching turn drafts.
  setQuestionDraft(keyA, { picked: [], custom: 'turn draft', preferCustom: true });
  stream('a', { type: 'event', event: { kind: 'turn/completed', hub_session_id: 'hub', raw: { params: { turn: { id: 't' } } } } });
  expect(getQuestionDraft(keyA)).toBeUndefined();

  // hostGeneration change prunes stale drafts for that runner only.
  setQuestionDraft(keyA, { picked: [], custom: 'old gen draft', preferCustom: true });
  pruneQuestionDraftsForRunners([{ id: 'a', hostGeneration: 'gen-2' }, { id: 'b', hostGeneration: 'gen' }]);
  expect(getQuestionDraft(keyA)).toBeUndefined();
  expect(getQuestionDraft(keyB)).toEqual({ picked: ['Staging'], custom: '', preferCustom: false });

  // resetActionState / resetConnection clears all drafts and command metadata.
  actions.resetActionState();
  expect(getQuestionDraft(keyB)).toBeUndefined();
});

it('reuses stable client_cmd_id across retries after unknown/indeterminate/unconfirmed outcomes and rotates to a fresh ID after confirmed terminal failure even when answer is unchanged', async () => {
  vi.useFakeTimers();
  const sentCmdIds: string[] = [];
  const responses = [
    () => new Response('boom', { status: 500 }), // command_outcome_unknown
    () => Response.json({ receipt: { status: 'indeterminate' } }), // indeterminate
    () => Response.json({ receipt: { status: 'accepted', result: { question_id: 'same' } } }), // question_unconfirmed
    () => Response.json({ receipt: { status: 'rejected', code: 'command_rejected' } }), // explicit terminal failure
    () => Response.json({ receipt: { status: 'rejected', code: 'command_rejected' } }), // retry same answer gets fresh ID
    () => Response.json({ receipt: { status: 'accepted', result: { question_id: 'same', response_sent: true } } }), // edited answer succeeds
  ];
  // Verify dispatchRemoteCommand still returns ok: false for indeterminate receipts.
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ receipt: { status: 'indeterminate' } })));
  const directIndeterminate = await dispatchRemoteCommand('b', 'hub', 'gen', {
    action: 'answer_question', question_id: 'same', answer: 'probe',
  }, 'probe-cmd');
  expect(directIndeterminate.ok).toBe(false);
  expect(directIndeterminate.errorCode).toBe('indeterminate');

  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
    sentCmdIds.push(body.client_cmd_id);
    return responses.shift()!();
  }));

  const { actions } = setup();
  const attemptKey = questionAttemptKey('b', question);
  setQuestionDraft(attemptKey, { picked: [], custom: 'initial answer', preferCustom: true });

  expect(await actions.answerQuestion(question, 'initial answer', 'b')).toBe('pending');
  vi.advanceTimersByTime(1500);
  expect(await actions.answerQuestion(question, 'initial answer', 'b')).toBe('pending');
  vi.advanceTimersByTime(1500);
  expect(await actions.answerQuestion(question, 'initial answer', 'b')).toBe('pending');
  vi.advanceTimersByTime(1500);

  // All three unknown/indeterminate/unconfirmed retries reuse the exact same client_cmd_id.
  expect(sentCmdIds).toHaveLength(3);
  expect(new Set(sentCmdIds).size).toBe(1);
  const stableId = sentCmdIds[0]!;

  // Explicit terminal rejection marks terminalFailure, preserves draft, and rotates ID on the next retry even if answer is unchanged.
  expect(await actions.answerQuestion(question, 'initial answer', 'b')).toBe('failed');
  expect(sentCmdIds[3]).toBe(stableId);
  expect(getQuestionCommandMeta(attemptKey)?.terminalFailure).toBe(true);
  expect(getQuestionDraft(attemptKey)?.custom).toBe('initial answer');

  expect(await actions.answerQuestion(question, 'initial answer', 'b')).toBe('failed');
  expect(sentCmdIds[4]).not.toBe(stableId);
  expect(getQuestionCommandMeta(attemptKey)?.terminalFailure).toBe(true);
  expect(getQuestionDraft(attemptKey)?.custom).toBe('initial answer');

  // Editing the answer after an explicit terminal failure also mints a fresh client_cmd_id.
  expect(await actions.answerQuestion(question, 'edited answer', 'b')).toBe('confirmed');
  expect(sentCmdIds[5]).not.toBe(stableId);
  expect(sentCmdIds[5]).not.toBe(sentCmdIds[4]);
  expect(getQuestionDraft(attemptKey)).toBeUndefined();
  expect(getQuestionCommandMeta(attemptKey)).toBeUndefined();
});

it('renders offline status banner and disables submission while offline in AgentHubQuestionCard', () => {
  const key = questionAttemptKey('a', question);
  setQuestionDraft(key, { picked: ['Option A'], custom: 'saved while offline', preferCustom: true });
  const offlineHtml = renderToStaticMarkup(createElement(AgentHubQuestionCard, {
    question: { ...question, options: [{ label: 'Option A' }] },
    busy: false,
    offline: true,
    isEn: true,
    draft: getQuestionDraft(key),
    onDraftChange: next => setQuestionDraft(key, next),
    onAnswer: async (): Promise<QuestionAnswerOutcome> => 'confirmed',
  }));
  expect(offlineHtml).toContain('role="status"');
  expect(offlineHtml).toContain('Waiting for connection');
  expect(offlineHtml).toContain('value="saved while offline"');
  expect(offlineHtml).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);

  const onlineHtml = renderToStaticMarkup(createElement(AgentHubQuestionCard, {
    question: { ...question, options: [{ label: 'Option A' }] },
    busy: false,
    offline: false,
    isEn: true,
    draft: getQuestionDraft(key),
    onDraftChange: next => setQuestionDraft(key, next),
    onAnswer: async (): Promise<QuestionAnswerOutcome> => 'confirmed',
  }));
  expect(onlineHtml).not.toContain('Waiting for connection');
  expect(onlineHtml).toContain('value="saved while offline"');
  expect(onlineHtml).not.toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
});

