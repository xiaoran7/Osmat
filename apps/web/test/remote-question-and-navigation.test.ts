import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { foldRemoteEvents, type RemoteRunnerInfo, type RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import {
  applyGlobalStreamFrameToInterventions, extractInitialGlobalInterventions, mergeGlobalPendingQuestions,
  type AgentHubControlPhase,
} from '../src/state/agentHubFsm';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

afterEach(() => vi.unstubAllGlobals());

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
  ['accepted', false, false], ['accepted', undefined, false], ['failed', true, false],
  ['rejected', true, false], ['accepted', true, true],
] as const)('requires explicit delivery on HTTP, SSE and replay (%s, %s)', async (status, sent, delivered) => {
  const { state, params, actions, stream } = setup();
  const receipt = { status, result: { question_id: 'same', response_sent: sent, turn: { id: 't' } } };
  vi.stubGlobal('fetch', async () => Response.json({ receipt }));
  const questions = () => Object.values(state.questions).map(q => q.runnerId).sort();
  expect(await actions.answerQuestion(question, 'answer', 'b')).toBe(delivered);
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
  stream('a', { receipt: { ...receipt, hub_session_id: 'hub' } });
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
  expect(await actions.answerQuestion({ ...question, hostGeneration: 'old' }, 'x', 'b')).toBe(false);
  expect(params.refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
  const first = actions.answerQuestion(question, 'a', 'a');
  const second = actions.answerQuestion(question, 'b', 'b');
  stream('b', { ...ready, pending_questions: [{ ...ready.pending_questions[0], turn_id: 'new' }] });
  const receipt = { status: 'accepted', result: { question_id: 'same', response_sent: true } };
  stream('b', { receipt: { ...receipt, result: { ...receipt.result, turn_id: 't' } } });
  stream('b', { event: { kind: 'turn/completed', hub_session_id: 'hub', raw: { params: { turn: { id: 't' } } } } });
  reply.resolve(Response.json({ receipt }));
  expect(await Promise.all([first, second])).toEqual([true, true]);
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
  expect(await actions.answerQuestion(question, 'answer', 'b')).toBe(true);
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
  ['question_unconfirmed', () => Response.json({ receipt: { status: 'accepted', result: { question_id: 'same', response_sent: false } } }), true],
  ['command_outcome_unknown', () => new Response('boom', { status: 500 }), true],
  ['command_rejected', () => Response.json({ receipt: { status: 'rejected', code: 'command_rejected' } }), false],
] as const)('returns false and preserves question state on %s', async (_kind, makeResponse, expectsRefresh) => {
  const performHaptic = vi.fn();
  vi.stubGlobal('window', {
    location: new URL('http://localhost/'), addEventListener: vi.fn(), OsmatAndroidBridge: { performHaptic },
  });
  vi.stubGlobal('fetch', async () => makeResponse());

  const { state, params, actions } = setup();
  expect(await actions.answerQuestion(question, 'draft answer', 'b')).toBe(false);
  expect(Object.values(state.questions).map(q => q.runnerId).sort()).toEqual(['a', 'b']);
  expect(performHaptic).toHaveBeenCalledWith('reject');
  const scheduleMock = params.timersRef.current.schedule as ReturnType<typeof vi.fn>;
  if (expectsRefresh) {
    expect(scheduleMock).toHaveBeenCalledWith('question:b', expect.any(Function), 500);
  } else {
    expect(scheduleMock).not.toHaveBeenCalled();
  }
});
