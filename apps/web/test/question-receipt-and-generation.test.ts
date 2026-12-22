import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemotePendingQuestion, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  applyGlobalStreamFrameToInterventions,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

function makeRunner(id: string, hostGeneration?: string): RemoteRunnerInfo {
  return {
    id,
    name: id,
    online: true,
    hostGeneration,
    workspaces: [],
  };
}

function makeSession(runnerId: string, hubSessionId: string, hostGeneration?: string): RemoteSessionInfo {
  return {
    runnerId,
    hubSessionId,
    hostGeneration,
    agentType: 'codex',
    title: hubSessionId,
    workspaceId: 'ws-1',
    workspacePath: '/repo',
    controlState: 'owned',
    status: 'running',
    updatedAt: 1,
  } as RemoteSessionInfo;
}

function makeQuestion(overrides: Partial<RemotePendingQuestion> = {}): RemotePendingQuestion {
  return {
    questionId: 'q-1',
    hubSessionId: 'hub-1',
    hostGeneration: 'gen-r2',
    turnId: 'turn-1',
    prompt: 'Continue?',
    options: [],
    multiSelect: false,
    ...overrides,
  };
}

function mountActions(overrides: Partial<UseAgentHubActionsParams> = {}) {
  let globalQuestions: Record<string, GlobalRemoteQuestion> = {};
  const toasts: string[] = [];
  const refreshSnapshot = vi.fn(async () => {});
  const refreshActiveHistory = vi.fn(async () => {});
  const timers = createTimerBag();
  const idempotency = createIdempotencyGuard();

  const params: UseAgentHubActionsParams = {
    runners: [makeRunner('r1', 'gen-r1'), makeRunner('r2', 'gen-r2')],
    sessionsRef: { current: [] },
    navigationEpochRef: { current: 1 },
    activeSession: makeSession('r1', 'hub-active', 'gen-active-session'),
    activeRunner: makeRunner('r1', 'gen-r1'),
    canonicalItems: [],
    optimisticPrompts: [],
    setOptimisticPrompts: vi.fn(),
    setSessions: vi.fn(),
    setActiveTarget: vi.fn(),
    setControlPhase: vi.fn(),
    setGlobalApprovals: vi.fn(),
    setGlobalQuestions: (upd) => {
      globalQuestions = typeof upd === 'function' ? upd(globalQuestions) : upd;
    },
    refreshSnapshot,
    refreshActiveHistory,
    idempotencyRef: { current: idempotency },
    timersRef: { current: timers },
    onToastRef: { current: (msg: string) => toasts.push(msg) },
    ...overrides,
  };

  let captured!: ReturnType<typeof useAgentHubActions>;
  function Harness() {
    captured = useAgentHubActions(params);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));

  return {
    actions: captured,
    getGlobalQuestions: () => globalQuestions,
    setInitialGlobalQuestions: (next: Record<string, GlobalRemoteQuestion>) => {
      globalQuestions = next;
    },
    toasts,
    refreshSnapshot,
    refreshActiveHistory,
    timers,
    idempotency,
  };
}

describe('applyGlobalStreamFrameToInterventions question receipt gating', () => {
  const baseQuestion: GlobalRemoteQuestion = {
    runnerId: 'r1',
    questionId: 'q-1',
    hubSessionId: 'hub-1',
    hostGeneration: 'gen-1',
    turnId: 'turn-1',
    prompt: 'Proceed?',
    options: [],
    multiSelect: false,
  };

  function runReceipt(status: string | undefined, result: Record<string, unknown>) {
    let approvals: Record<string, GlobalRemoteApproval> = {};
    let questions: Record<string, GlobalRemoteQuestion> = { 'q-1': baseQuestion };
    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: {
          receipt: {
            ...(status !== undefined ? { status } : {}),
            result,
          },
        },
      },
      (upd) => { approvals = upd(approvals); },
      (upd) => { questions = upd(questions); },
      () => {},
    );
    return { approvals, questions };
  }

  it('retains pending question on rejected, failed, or unsent receipts', () => {
    expect(Object.keys(runReceipt('rejected', { question_id: 'q-1' }).questions)).toEqual(['q-1']);
    expect(Object.keys(runReceipt('failed', { question_id: 'q-1' }).questions)).toEqual(['q-1']);
    expect(Object.keys(runReceipt('accepted', { question_id: 'q-1', response_sent: false }).questions)).toEqual(['q-1']);
    expect(Object.keys(runReceipt(undefined, { question_id: 'q-1', response_sent: true }).questions)).toEqual(['q-1']);
  });

  it('removes pending question on accepted receipt when response_sent is not false', () => {
    expect(Object.keys(runReceipt('accepted', { question_id: 'q-1', response_sent: true }).questions)).toEqual([]);
    expect(Object.keys(runReceipt('accepted', { question_id: 'q-1' }).questions)).toEqual([]);
  });
});

describe('useAgentHubActions answerQuestion cross-runner isolation', () => {
  it('uses target runner hostGeneration and never falls back to activeRunner or activeSession', async () => {
    const dispatchedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      dispatchedBodies.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response(
        JSON.stringify({ receipt: { status: 'accepted', result: { question_id: 'q-1', response_sent: true } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const harness = mountActions({
      runners: [makeRunner('r1', 'gen-active-runner'), makeRunner('r2', 'gen-r2')],
      activeRunner: makeRunner('r1', 'gen-active-runner'),
      activeSession: makeSession('r1', 'hub-active', 'gen-active-session'),
    });
    harness.setInitialGlobalQuestions({
      'q-1': {
        ...makeQuestion({ hubSessionId: 'hub-r2', hostGeneration: 'gen-r2', turnId: 'turn-r2' }),
        runnerId: 'r2',
      },
    });

    const ok = await harness.actions.answerQuestion(
      makeQuestion({ hubSessionId: 'hub-r2', hostGeneration: 'gen-r2', turnId: 'turn-r2' }),
      'yes',
      'r2',
    );
    harness.timers.clearAll();

    expect(ok).toBe(true);
    expect(dispatchedBodies).toHaveLength(1);
    expect(dispatchedBodies[0]!.url).toContain('/v3/remote/runners/r2/commands');
    expect(dispatchedBodies[0]!.body.host_generation).toBe('gen-r2');
    expect(Object.keys(harness.getGlobalQuestions())).toEqual([]);
  });

  it('rejects when target runner and question lack hostGeneration even if activeRunner/activeSession have one', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const harness = mountActions({
      runners: [makeRunner('r1', 'gen-active-runner'), makeRunner('r2', undefined)],
      activeRunner: makeRunner('r1', 'gen-active-runner'),
      activeSession: makeSession('r1', 'hub-active', 'gen-active-session'),
    });

    const ok = await harness.actions.answerQuestion(
      makeQuestion({ hubSessionId: 'hub-r2', hostGeneration: undefined }),
      'yes',
      'r2',
    );

    expect(ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(harness.refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
    expect(harness.toasts).toContain('缺少 Runner 上下文，请稍候自动同步');
  });

  it('rejects mismatched question.hostGeneration and triggers silent forceHello snapshot refresh', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const harness = mountActions({
      runners: [makeRunner('r1', 'gen-r1'), makeRunner('r2', 'gen-r2-new')],
    });

    const ok = await harness.actions.answerQuestion(
      makeQuestion({ hubSessionId: 'hub-r2', hostGeneration: 'gen-r2-stale' }),
      'yes',
      'r2',
    );

    expect(ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(harness.refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
    expect(harness.toasts).toContain('缺少 Runner 上下文，请稍候自动同步');
  });

  it('scopes idempotency key by runner, hubSessionId, and questionId and verifies identity before global deletion', async () => {
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let callCount = 0;

    globalThis.fetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) await firstPending;
      return new Response(
        JSON.stringify({ receipt: { status: 'accepted', result: { question_id: 'q-1', response_sent: true } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const harness = mountActions();
    harness.setInitialGlobalQuestions({
      'q-1': {
        ...makeQuestion({ hubSessionId: 'hub-other', hostGeneration: 'gen-r2', turnId: 'turn-other' }),
        runnerId: 'r2',
      },
    });

    const qR2 = makeQuestion({ hubSessionId: 'hub-r2', hostGeneration: 'gen-r2', turnId: 'turn-1' });
    const qR1 = makeQuestion({ hubSessionId: 'hub-r1', hostGeneration: 'gen-r1', turnId: 'turn-1' });

    const p1 = harness.actions.answerQuestion(qR2, 'a', 'r2');
    const duplicate = await harness.actions.answerQuestion(qR2, 'a', 'r2');
    const otherRunner = await harness.actions.answerQuestion(qR1, 'b', 'r1');
    releaseFirst();
    const firstResult = await p1;
    harness.timers.clearAll();

    expect(duplicate).toBe(false);
    expect(otherRunner).toBe(true);
    expect(firstResult).toBe(true);
    expect(callCount).toBe(2);
    // Global question with a different hubSessionId/turnId must remain intact
    expect(harness.getGlobalQuestions()['q-1']?.hubSessionId).toBe('hub-other');
  });
});
