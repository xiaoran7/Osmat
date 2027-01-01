/**
 * Behavioral Regression Suite for Codex Release Settlement & Live-Session Writer Guards
 * (`codex-handoff-writer-guards.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  RemotePendingApproval,
  RemotePendingQuestion,
  RemoteRunnerInfo,
  RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import type { OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';
import { createTimerBag } from '../src/state/ephemeralStores';
import { clearAllQuestionDrafts, getQuestionDraft, setQuestionDraft } from '../src/state/questionDraftStore';

interface HookHarness {
  effects: Array<() => void>;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  cbIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect(effect: () => void, deps?: unknown[]) {
      const harness = harnessBox.current;
      if (!harness) return actual.useEffect(effect, deps);
      harness.effects.push(effect);
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      const idx = h.cbIdx++;
      const prev = h.callbacks[idx];
      if (prev && depsEqual(prev.deps, deps)) return prev.fn;
      h.callbacks[idx] = { fn, deps };
      return fn;
    },
  };
});

import {
  ACQUIRING_CONTROL_BLOCK_REASON_ZH,
  applyConfirmedControlToSessions,
  applyConfirmedControlWithOutcome,
  DESKTOP_OCCUPIED_BLOCK_REASON_ZH,
  getControlTransitionBlockReason,
  getLiveSessionWriteBlockReason,
  isCodexDesktopOccupied,
  isSettledReleaseBinding,
  RELEASING_CONTROL_BLOCK_REASON_ZH,
  resolveSessionControlTransition,
  type SessionControlEffectSnapshot,
} from '../src/lib/codexControlView';
import { releaseSessionControl } from '../src/lib/codexTakeover';
import { getSendPromptBlockReason } from '../src/lib/remoteCommandReconcile';
import { questionAttemptKey } from '../src/state/agentHubFsm';
import { useAgentHubActions } from '../src/state/useAgentHubActions';

function createHookHarness(): HookHarness {
  return { effects: [], states: [], refs: [], callbacks: [], stateIdx: 0, refIdx: 0, cbIdx: 0 };
}

function renderHook<T>(h: HookHarness, fn: () => T): T {
  h.stateIdx = 0;
  h.refIdx = 0;
  h.cbIdx = 0;
  harnessBox.current = h;
  try {
    const result = fn();
    for (const effect of h.effects.splice(0)) effect();
    return result;
  } finally {
    harnessBox.current = null;
  }
}

const threadId = '019c8e11-2233-4455-8899-aabbccddeeff';

const baseRunner: RemoteRunnerInfo = {
  id: 'pc',
  label: 'Workstation',
  online: true,
  hostGeneration: 'g1',
  codexSessionControl: true,
  sessionRelease: true,
  candidates: [],
};

const baseSession: RemoteSessionInfo = {
  runnerId: 'pc',
  hubSessionId: 'hub-1',
  providerSessionId: threadId,
  hostGeneration: 'g1',
  title: 'Codex handoff test',
  agent: 'codex',
  workspacePath: 'D:\\repo',
  online: true,
  controlConnected: true,
  executionState: 'idle',
  currentTurnId: null,
  desktopActive: false,
};

afterEach(() => {
  clearAllQuestionDrafts();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('isSettledReleaseBinding & release transition convergence', () => {
  it('accepts only disconnected non-active, non-transitional, turnless bindings as settled', () => {
    expect(isSettledReleaseBinding({ controlConnected: false, executionState: 'idle', currentTurnId: null })).toBe(true);
    expect(isSettledReleaseBinding({ controlConnected: false, executionState: 'unknown', currentTurnId: null })).toBe(true);
    expect(isSettledReleaseBinding({ controlConnected: false, executionState: 'completed', currentTurnId: null })).toBe(true);

    const unsettledCases = [
      { controlConnected: true, executionState: 'idle', currentTurnId: null },
      { controlConnected: false, executionState: '', currentTurnId: null },
      { controlConnected: false, executionState: '   ', currentTurnId: null },
      { controlConnected: false, executionState: undefined, currentTurnId: null },
      { controlConnected: false, executionState: 'releasing_control', currentTurnId: null },
      { controlConnected: false, executionState: 'connecting', currentTurnId: null },
      { controlConnected: false, executionState: 'starting', currentTurnId: null },
      { controlConnected: false, executionState: 'running', currentTurnId: null },
      { controlConnected: false, executionState: 'awaiting_permission', currentTurnId: null },
      { controlConnected: false, executionState: 'awaiting_input', currentTurnId: null },
      { controlConnected: false, executionState: 'awaiting_approval', currentTurnId: null },
      { controlConnected: false, executionState: 'idle', currentTurnId: 'turn-live-1' },
      { controlConnected: false, executionState: 'unknown', currentTurnId: 'turn-live-2' },
    ];
    for (const candidate of unsettledCases) {
      expect(isSettledReleaseBinding(candidate)).toBe(false);
    }
  });

  it('never converges release in resolveSessionControlTransition for connecting/starting/running/awaiting_*/live-turn snapshots (N=20)', () => {
    const prev: SessionControlEffectSnapshot = {
      runnerId: 'pc',
      hubSessionId: 'hub-1',
      providerSessionId: threadId,
      visible: true,
      generation: 'g1',
      controlConnected: true,
      executionState: 'idle',
      currentTurnId: null,
      desktopActive: false,
    };

    const unsettledStates: Array<Partial<SessionControlEffectSnapshot>> = [
      { controlConnected: false, executionState: 'releasing_control', currentTurnId: null },
      { controlConnected: false, executionState: 'connecting', currentTurnId: null },
      { controlConnected: false, executionState: 'starting', currentTurnId: null },
      { controlConnected: false, executionState: 'running', currentTurnId: null },
      { controlConnected: false, executionState: 'running', currentTurnId: 'turn-1' },
      { controlConnected: false, executionState: 'awaiting_permission', currentTurnId: null },
      { controlConnected: false, executionState: 'awaiting_input', currentTurnId: null },
      { controlConnected: false, executionState: 'idle', currentTurnId: 'turn-1' },
    ];

    for (let i = 0; i < 20; i += 1) {
      for (const patch of unsettledStates) {
        const transition = resolveSessionControlTransition(prev, { ...prev, ...patch }, true, 'release');
        expect(transition.converged).toBeUndefined();
        expect(transition.abortActive).toBe(false);
      }
      const settled = resolveSessionControlTransition(
        prev,
        { ...prev, controlConnected: false, executionState: 'idle', currentTurnId: null },
        true,
        'release',
      );
      expect(settled.converged).toBe(true);
      expect(settled.abortActive).toBe(true);
    }
  });

  it('rejects active, connecting, or turn-bearing confirmed release bindings in applyConfirmedControlToSessions and applyConfirmedControlWithOutcome', () => {
    const releasingList: RemoteSessionInfo[] = [
      { ...baseSession, controlConnected: false, executionState: 'releasing_control', currentTurnId: null },
    ];
    const idleList: RemoteSessionInfo[] = [
      { ...baseSession, controlConnected: false, executionState: 'idle', currentTurnId: null },
    ];

    const invalidConfirmedBindings = [
      { executionState: 'connecting', currentTurnId: null },
      { executionState: 'starting', currentTurnId: null },
      { executionState: 'running', currentTurnId: null },
      { executionState: 'running', currentTurnId: 'turn-9' },
      { executionState: 'awaiting_permission', currentTurnId: null },
      { executionState: 'idle', currentTurnId: 'turn-9' },
      { executionState: 'releasing_control', currentTurnId: 'turn-9' },
      { executionState: '', currentTurnId: null },
    ];

    for (const invalid of invalidConfirmedBindings) {
      const confirmed = {
        hubSessionId: 'hub-1',
        hostGeneration: 'g1',
        providerSessionId: threadId,
        controlConnected: false,
        executionState: invalid.executionState,
        currentTurnId: invalid.currentTurnId,
      };
      expect(applyConfirmedControlToSessions(releasingList, 'pc', confirmed, 10_000)).toBe(releasingList);
      expect(applyConfirmedControlWithOutcome(releasingList, 'pc', confirmed, 10_000).accepted).toBe(false);
      expect(applyConfirmedControlWithOutcome(idleList, 'pc', confirmed, 10_000).accepted).toBe(false);
    }

    // Intermediate releasing_control without an active turn remains accepted during settling.
    const controlledList: RemoteSessionInfo[] = [{ ...baseSession, controlConnected: true, executionState: 'idle' }];
    const intermediateOutcome = applyConfirmedControlWithOutcome(
      controlledList,
      'pc',
      {
        hubSessionId: 'hub-1',
        hostGeneration: 'g1',
        providerSessionId: threadId,
        controlConnected: false,
        executionState: 'releasing_control',
        currentTurnId: null,
      },
      10_000,
    );
    expect(intermediateOutcome.accepted).toBe(true);
    expect(intermediateOutcome.sessions[0]?.executionState).toBe('releasing_control');
  });

  it('throws unknown-release error in releaseSessionControl when post-loop binding is connecting, active, or has a live current_turn_id (N=20)', async () => {
    const invalidFinalBindings = [
      { execution_state: 'connecting', current_turn_id: null },
      { execution_state: 'starting', current_turn_id: null },
      { execution_state: 'running', current_turn_id: null },
      { execution_state: 'running', current_turn_id: 'turn-live-77' },
      { execution_state: 'awaiting_permission', current_turn_id: null },
      { execution_state: 'idle', current_turn_id: 'turn-live-77' },
    ];

    for (let run = 0; run < 20; run += 1) {
      const bad = invalidFinalBindings[run % invalidFinalBindings.length]!;
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) as { client_cmd_id?: string } : {};
        return Response.json({
          receipt: {
            client_cmd_id: body.client_cmd_id,
            status: 'accepted',
            result: {
              binding: {
                hub_session_id: 'hub-1',
                host_generation: 'g1',
                provider_session_id: threadId,
                control_connected: false,
                execution_state: bad.execution_state,
                current_turn_id: bad.current_turn_id,
              },
            },
          },
        });
      }));
      await expect(
        releaseSessionControl(baseSession, new AbortController().signal, vi.fn()),
      ).rejects.toThrow('尚未确认释放结果，请刷新会话查看控制权');
    }
  });
});

describe('getSendPromptBlockReason & live-session write guards in useAgentHubActions', () => {
  it('keeps 3-arg getSendPromptBlockReason backward compatible and blocks on optional desktopOccupied=true', () => {
    expect(getSendPromptBlockReason('idle', 'g1', false)).toBeNull();
    expect(getSendPromptBlockReason('releasing_control', 'g1', false)).toBe(RELEASING_CONTROL_BLOCK_REASON_ZH);
    expect(getSendPromptBlockReason('idle', '', false)).toContain('host_generation');
    expect(getSendPromptBlockReason('idle', 'g1', true)).toContain('正在发送指令');
    expect(getSendPromptBlockReason('idle', 'g1', false, true)).toBe(DESKTOP_OCCUPIED_BLOCK_REASON_ZH);
    expect(getSendPromptBlockReason('releasing_control', 'g1', false, true)).toBe(RELEASING_CONTROL_BLOCK_REASON_ZH);
    expect(getSendPromptBlockReason('idle', 'g1', false, false, 'release')).toBe(RELEASING_CONTROL_BLOCK_REASON_ZH);
    expect(getSendPromptBlockReason('idle', 'g1', false, false, 'acquire')).toBe(ACQUIRING_CONTROL_BLOCK_REASON_ZH);
    expect(getControlTransitionBlockReason('release')).toBe(RELEASING_CONTROL_BLOCK_REASON_ZH);
    expect(getControlTransitionBlockReason('acquire')).toBe(ACQUIRING_CONTROL_BLOCK_REASON_ZH);
    expect(getControlTransitionBlockReason(undefined)).toBeNull();
    expect(getLiveSessionWriteBlockReason([], 'pc', 'hub-1', baseRunner, 'release')).toBe(RELEASING_CONTROL_BLOCK_REASON_ZH);
    expect(getLiveSessionWriteBlockReason([], 'pc', 'hub-1', baseRunner, 'acquire')).toBe(ACQUIRING_CONTROL_BLOCK_REASON_ZH);
  });

  it('detects live desktop occupancy from session.desktopActive or matching runner candidate', () => {
    const uncontrolled: RemoteSessionInfo = { ...baseSession, controlConnected: false, desktopActive: false };
    const occupiedRunner: RemoteRunnerInfo = {
      ...baseRunner,
      candidates: [
        {
          provider: 'codex',
          providerSessionId: threadId.toUpperCase(),
          workspacePath: 'D:\\repo',
          title: 'Active on desktop',
          desktopActive: true,
        },
      ],
    };
    expect(isCodexDesktopOccupied({ ...uncontrolled, desktopActive: true }, baseRunner)).toBe(true);
    expect(isCodexDesktopOccupied(uncontrolled, occupiedRunner)).toBe(true);
    expect(isCodexDesktopOccupied(baseSession, occupiedRunner)).toBe(false);
    expect(getLiveSessionWriteBlockReason([{ ...uncontrolled, desktopActive: true }], 'pc', 'hub-1', baseRunner))
      .toBe(DESKTOP_OCCUPIED_BLOCK_REASON_ZH);
    expect(getLiveSessionWriteBlockReason([{ ...uncontrolled, executionState: 'releasing_control' }], 'pc', 'hub-1', baseRunner))
      .toBe(RELEASING_CONTROL_BLOCK_REASON_ZH);
  });

  function setupActions(opts: {
    staleActiveSession: RemoteSessionInfo;
    liveSession: RemoteSessionInfo;
    runner?: RemoteRunnerInfo;
    optimisticPrompts?: OptimisticRemotePrompt[];
  }) {
    const h = createHookHarness();
    const fetchSpy = vi.fn(async () => Response.json({ receipt: { status: 'accepted' } }));
    vi.stubGlobal('fetch', fetchSpy);
    const toasts: string[] = [];
    const sessionsRef = { current: [opts.liveSession] };
    const setOptimisticPrompts = vi.fn();
    const idempotency = createIdempotencyGuard();
    const actions = renderHook(h, () => useAgentHubActions({
      runners: [opts.runner ?? baseRunner],
      sessionsRef,
      navigationEpochRef: { current: 1 },
      connectionEpochRef: { current: 1 },
      activeSession: opts.staleActiveSession,
      activeRunner: opts.runner ?? baseRunner,
      canonicalItems: [],
      optimisticPrompts: opts.optimisticPrompts ?? [],
      setOptimisticPrompts,
      setSessions: vi.fn(),
      setActiveTarget: vi.fn(),
      setControlPhase: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: idempotency },
      timersRef: { current: createTimerBag() },
      onToastRef: { current: (msg: string) => { toasts.push(msg); } },
    }));
    return { actions, fetchSpy, toasts, setOptimisticPrompts, sessionsRef };
  }

  it('blocks sendOptimisticPrompt using live sessionsRef state during releasing_control or desktop occupancy (N=20)', async () => {
    for (let i = 0; i < 20; i += 1) {
      const liveOccupied: RemoteSessionInfo = {
        ...baseSession,
        controlConnected: false,
        desktopActive: true,
        executionState: 'running',
      };
      const occ = setupActions({ staleActiveSession: baseSession, liveSession: liveOccupied });
      const sentOcc = await occ.actions.sendOptimisticPrompt('hello from remote');
      expect(sentOcc).toBe(false);
      expect(occ.fetchSpy).not.toHaveBeenCalled();
      expect(occ.setOptimisticPrompts).not.toHaveBeenCalled();
      expect(occ.toasts).toEqual([DESKTOP_OCCUPIED_BLOCK_REASON_ZH]);

      const liveReleasing: RemoteSessionInfo = {
        ...baseSession,
        controlConnected: false,
        desktopActive: false,
        executionState: 'releasing_control',
      };
      const rel = setupActions({ staleActiveSession: baseSession, liveSession: liveReleasing });
      const sentRel = await rel.actions.sendOptimisticPrompt('hello during release');
      expect(sentRel).toBe(false);
      expect(rel.fetchSpy).not.toHaveBeenCalled();
      expect(rel.setOptimisticPrompts).not.toHaveBeenCalled();
      expect(rel.toasts).toEqual([RELEASING_CONTROL_BLOCK_REASON_ZH]);
    }
  });

  it('blocks retryOptimisticPrompt (both normal and unknown-outcome paths) when live session is desktop-occupied or releasing_control', async () => {
    const failedNormal: OptimisticRemotePrompt = {
      id: 'opt-normal',
      runnerId: 'pc',
      hubSessionId: 'hub-1',
      text: 'retry normal',
      rawText: 'retry normal',
      clientCmdId: 'cmd-normal',
      createdAt: 1000,
      status: 'failed',
      errorCode: 'runner_offline',
      acquireControl: true,
    };
    const failedUnknown: OptimisticRemotePrompt = {
      ...failedNormal,
      id: 'opt-unknown',
      text: 'retry unknown',
      rawText: 'retry unknown',
      clientCmdId: 'cmd-unknown',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'g1', command: { action: 'send_prompt', text: 'retry unknown' } },
    };

    const liveOccupied: RemoteSessionInfo = {
      ...baseSession,
      controlConnected: false,
      desktopActive: true,
      executionState: 'idle',
    };

    const normalRun = setupActions({
      staleActiveSession: baseSession,
      liveSession: liveOccupied,
      optimisticPrompts: [failedNormal],
    });
    expect(await normalRun.actions.retryOptimisticPrompt('opt-normal')).toBe(false);
    expect(normalRun.fetchSpy).not.toHaveBeenCalled();
    expect(normalRun.toasts).toEqual([DESKTOP_OCCUPIED_BLOCK_REASON_ZH]);

    const unknownRun = setupActions({
      staleActiveSession: baseSession,
      liveSession: liveOccupied,
      optimisticPrompts: [failedUnknown],
    });
    expect(await unknownRun.actions.retryOptimisticPrompt('opt-unknown')).toBe(false);
    expect(unknownRun.fetchSpy).not.toHaveBeenCalled();
    expect(unknownRun.toasts).toEqual([DESKTOP_OCCUPIED_BLOCK_REASON_ZH]);
  });

  it('blocks resolveApproval and answerQuestion during releasing_control or desktop occupancy while preserving question drafts', async () => {
    const approval: RemotePendingApproval = {
      approvalId: 'appr-1',
      hubSessionId: 'hub-1',
      hostGeneration: 'g1',
      title: 'Run shell command',
      createdAtMs: 1000,
    };
    const question: RemotePendingQuestion = {
      questionId: 'q-1',
      hubSessionId: 'hub-1',
      hostGeneration: 'g1',
      prompt: 'Choose environment',
      createdAtMs: 1000,
    };
    const qKey = questionAttemptKey('pc', question);
    setQuestionDraft(qKey, { picked: [], custom: 'staging-keep-me', preferCustom: true });

    const scenarios: Array<{ live: RemoteSessionInfo; expectedToast: string }> = [
      {
        live: { ...baseSession, controlConnected: false, executionState: 'releasing_control', desktopActive: false },
        expectedToast: RELEASING_CONTROL_BLOCK_REASON_ZH,
      },
      {
        live: { ...baseSession, controlConnected: false, executionState: 'running', desktopActive: true },
        expectedToast: DESKTOP_OCCUPIED_BLOCK_REASON_ZH,
      },
    ];

    for (const { live, expectedToast } of scenarios) {
      const env = setupActions({ staleActiveSession: baseSession, liveSession: live });
      expect(await env.actions.resolveApproval(approval, true)).toBe(false);
      expect(await env.actions.answerQuestion(question, 'staging-keep-me')).toBe('failed');
      expect(env.fetchSpy).not.toHaveBeenCalled();
      expect(env.toasts).toEqual([expectedToast, expectedToast]);
      expect(getQuestionDraft(qKey)).toEqual({ picked: [], custom: 'staging-keep-me', preferCustom: true });
    }
  });

  function setupTransitionEnv(opts: {
    session: RemoteSessionInfo;
    extraSessions?: RemoteSessionInfo[];
    runners?: RemoteRunnerInfo[];
    optimisticPrompts?: OptimisticRemotePrompt[];
    fetchImpl: typeof fetch;
  }) {
    const h = createHookHarness();
    const fetchSpy = vi.fn(opts.fetchImpl);
    vi.stubGlobal('fetch', fetchSpy);
    const toasts: string[] = [];
    const sessionsRef = { current: [opts.session, ...(opts.extraSessions ?? [])] };
    const connectionEpochRef = { current: 1 };
    const setOptimisticPrompts = vi.fn();
    const idempotency = createIdempotencyGuard();
    const runnerList = opts.runners ?? [baseRunner];
    const render = () => renderHook(h, () => useAgentHubActions({
      runners: runnerList,
      sessionsRef,
      navigationEpochRef: { current: 1 },
      connectionEpochRef,
      activeSession: opts.session,
      activeRunner: runnerList[0] ?? baseRunner,
      canonicalItems: [],
      optimisticPrompts: opts.optimisticPrompts ?? [],
      setOptimisticPrompts,
      setSessions: vi.fn(),
      setActiveTarget: vi.fn(),
      setControlPhase: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: idempotency },
      timersRef: { current: createTimerBag() },
      onToastRef: { current: (msg: string) => { toasts.push(msg); } },
    }));
    return { actions: render(), render, fetchSpy, toasts, setOptimisticPrompts, connectionEpochRef };
  }

  function makePendingFetch() {
    let resolveNext: ((res: Response) => void) | null = null;
    let rejectNext: ((err: unknown) => void) | null = null;
    const impl = (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      resolveNext = resolve;
      rejectNext = reject;
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')), { once: true });
    });
    return {
      impl: impl as typeof fetch,
      resolve: (res: Response) => resolveNext?.(res),
      reject: (err: unknown) => rejectNext?.(err),
    };
  }

  it('blocks all six write paths during in-flight release and acquire before any receipt arrives (N=20)', async () => {
    const failedNormal: OptimisticRemotePrompt = {
      id: 'opt-normal', runnerId: 'pc', hubSessionId: 'hub-1', text: 'retry normal', rawText: 'retry normal',
      clientCmdId: 'cmd-normal', createdAt: 1000, status: 'failed', errorCode: 'runner_offline', acquireControl: true,
    };
    const failedUnknown: OptimisticRemotePrompt = {
      ...failedNormal, id: 'opt-unknown', text: 'retry unknown', rawText: 'retry unknown', clientCmdId: 'cmd-unknown',
      errorCode: 'command_outcome_unknown', retryCommand: { hostGeneration: 'g1', command: { action: 'send_prompt', text: 'retry unknown' } },
    };
    const pendingAsyncStart: OptimisticRemotePrompt = {
      ...failedNormal, id: 'opt-sent', text: 'pending start', rawText: 'pending start', clientCmdId: 'cmd-sent',
      status: 'sent', errorCode: undefined,
    };
    const approval: RemotePendingApproval = {
      approvalId: 'appr-fence', hubSessionId: 'hub-1', hostGeneration: 'g1', title: 'Approve', createdAtMs: 1000,
    };
    const question: RemotePendingQuestion = {
      questionId: 'q-fence', hubSessionId: 'hub-1', hostGeneration: 'g1', prompt: 'Pick one', createdAtMs: 1000,
    };
    const qKey = questionAttemptKey('pc', question);

    for (let run = 0; run < 20; run += 1) {
      for (const mode of ['release', 'acquire'] as const) {
        const expectedReason = mode === 'release' ? RELEASING_CONTROL_BLOCK_REASON_ZH : ACQUIRING_CONTROL_BLOCK_REASON_ZH;
        const session: RemoteSessionInfo = mode === 'release'
          ? { ...baseSession, controlConnected: true, executionState: 'idle' }
          : { ...baseSession, controlConnected: false, executionState: 'idle' };
        setQuestionDraft(qKey, { picked: [], custom: `keep-${mode}-${run}`, preferCustom: true });
        const pending = makePendingFetch();
        const env = setupTransitionEnv({
          session,
          optimisticPrompts: [failedNormal, failedUnknown, pendingAsyncStart],
          fetchImpl: pending.impl,
        });

        const ctrl = new AbortController();
        const transitionPromise = env.actions.changeSessionControl(mode, ctrl.signal, vi.fn()).catch(() => {});
        await Promise.resolve();
        expect(env.fetchSpy).toHaveBeenCalledTimes(1);

        expect(await env.actions.sendOptimisticPrompt('concurrent prompt')).toBe(false);
        expect(await env.actions.retryOptimisticPrompt('opt-normal')).toBe(false);
        expect(await env.actions.retryOptimisticPrompt('opt-unknown')).toBe(false);
        expect(await env.actions.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次')).toBe(false);
        expect(await env.actions.resolveApproval(approval, true)).toBe(false);
        expect(await env.actions.answerQuestion(question, 'answer')).toBe('failed');
        await expect(env.actions.changeSessionControl(mode, new AbortController().signal, vi.fn()))
          .rejects.toThrow(expectedReason);
        await expect(env.actions.changeSessionControl(mode === 'release' ? 'acquire' : 'release', new AbortController().signal, vi.fn()))
          .rejects.toThrow(expectedReason);

        expect(env.fetchSpy).toHaveBeenCalledTimes(1);
        expect(env.setOptimisticPrompts).not.toHaveBeenCalled();
        expect(env.toasts).toEqual(Array(6).fill(expectedReason));
        expect(getQuestionDraft(qKey)).toEqual({ picked: [], custom: `keep-${mode}-${run}`, preferCustom: true });

        ctrl.abort();
        await transitionPromise;
      }
    }
  });

  it('releases the fence on abort, error, and connection-epoch reset without letting a stale call clear a newer fence', async () => {
    const pending1 = makePendingFetch();
    const env = setupTransitionEnv({
      session: { ...baseSession, controlConnected: true, executionState: 'idle' },
      fetchImpl: pending1.impl,
    });

    // 1. Abort releases fence immediately for subsequent writes.
    const ctrl1 = new AbortController();
    const p1 = env.actions.changeSessionControl('release', ctrl1.signal, vi.fn()).catch(() => {});
    await Promise.resolve();
    ctrl1.abort();
    await p1;

    env.fetchSpy.mockImplementationOnce(async () => Response.json({ receipt: { status: 'accepted' } }));
    expect(await env.actions.sendOptimisticPrompt('after abort')).toBe(true);

    // 2. Network/command error releases fence immediately.
    env.fetchSpy.mockImplementationOnce(async () => { throw new Error('network down'); });
    await expect(env.actions.changeSessionControl('release', new AbortController().signal, vi.fn()))
      .rejects.toThrow();
    env.fetchSpy.mockImplementationOnce(async () => Response.json({ receipt: { status: 'accepted' } }));
    expect(await env.actions.sendOptimisticPrompt('after error')).toBe(true);

    // 3. Connection-epoch reset clears fence, and stale epoch-1 settlement must not clear epoch-2's active fence.
    const stalePending = makePendingFetch();
    env.fetchSpy.mockImplementationOnce(stalePending.impl);
    const stalePromise = env.actions.changeSessionControl('release', new AbortController().signal, vi.fn()).catch(() => {});
    await Promise.resolve();

    env.connectionEpochRef.current = 2;
    env.actions.resetActionState();

    const epoch2Pending = makePendingFetch();
    env.fetchSpy.mockImplementationOnce(epoch2Pending.impl);
    const epoch2Ctrl = new AbortController();
    const epoch2Promise = env.actions.changeSessionControl('acquire', epoch2Ctrl.signal, vi.fn()).catch(() => {});
    await Promise.resolve();

    // Settle stale epoch-1 call; epoch-2's acquire fence must still block writes.
    stalePending.reject(new Error('stale epoch-1 failed'));
    await stalePromise;

    env.toasts.length = 0;
    expect(await env.actions.sendOptimisticPrompt('blocked by epoch 2')).toBe(false);
    expect(env.toasts).toEqual([ACQUIRING_CONTROL_BLOCK_REASON_ZH]);

    epoch2Ctrl.abort();
    await epoch2Promise;
  });

  it('isolates the transition fence per runnerId::hubSessionId so other sessions remain writable', async () => {
    const otherHub: RemoteSessionInfo = {
      ...baseSession, hubSessionId: 'hub-2', controlConnected: true, executionState: 'awaiting_approval', currentTurnId: 'turn-other',
    };
    const otherRunner: RemoteRunnerInfo = { ...baseRunner, id: 'pc-2', label: 'Workstation 2' };
    const otherRunnerSession: RemoteSessionInfo = {
      ...baseSession, runnerId: 'pc-2', hubSessionId: 'hub-1', controlConnected: true, executionState: 'awaiting_input', currentTurnId: 'turn-other-2',
    };
    const pending = makePendingFetch();
    const env = setupTransitionEnv({
      session: { ...baseSession, controlConnected: true, executionState: 'idle' },
      extraSessions: [otherHub, otherRunnerSession],
      runners: [baseRunner, otherRunner],
      fetchImpl: pending.impl,
    });

    const ctrl = new AbortController();
    const transitionPromise = env.actions.changeSessionControl('release', ctrl.signal, vi.fn()).catch(() => {});
    await Promise.resolve();
    expect(env.fetchSpy).toHaveBeenCalledTimes(1);

    env.fetchSpy.mockImplementation(async (_url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) as {
        client_cmd_id?: string;
        command?: { approval_id?: string; question_id?: string };
      } : {};
      return Response.json({
        receipt: {
          client_cmd_id: body.client_cmd_id,
          status: 'accepted',
          result: {
            response_sent: true,
            ...(body.command?.approval_id ? { approval_id: body.command.approval_id } : {}),
            ...(body.command?.question_id ? { question_id: body.command.question_id } : {}),
          },
        },
      });
    });
    expect(await env.actions.sendOptimisticPrompt('other hub', true, otherHub)).toBe(true);
    expect(await env.actions.sendOptimisticPrompt('other runner', true, otherRunnerSession)).toBe(true);
    expect(await env.actions.resolveApproval({
      approvalId: 'appr-other', hubSessionId: 'hub-2', hostGeneration: 'g1', turnId: 'turn-other', title: 'Other', createdAtMs: 1000,
    }, true, 'pc')).toBe('confirmed');
    expect(await env.actions.answerQuestion({
      questionId: 'q-other', hubSessionId: 'hub-1', hostGeneration: 'g1', turnId: 'turn-other-2', prompt: 'Other', createdAtMs: 1000,
    }, 'yes', 'pc-2')).toBe('confirmed');
    expect(env.toasts).toEqual(['已回复远端提问']);

    ctrl.abort();
    await transitionPromise;
  });
});
