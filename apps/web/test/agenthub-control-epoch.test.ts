import { createElement, type SetStateAction } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubControlPhase, OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-a',
    hostGeneration: 'gen-1',
    title: 'Session A',
    agent: 'codex',
    workspacePath: '/workspace/a',
    online: true,
    executionState: 'running',
    controlConnected: true,
    currentTurnId: 'turn-1',
    ...overrides,
  };
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    online: true,
    hostGeneration: 'gen-1',
    candidates: [],
    workspaces: ['/workspace/a'],
    workspaceLabels: {},
    remoteFsSupported: true,
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function applyUpdater<T>(prev: T, next: SetStateAction<T>): T {
  return typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
}

function createHarness(initial: {
  sessionA: RemoteSessionInfo;
  sessionB?: RemoteSessionInfo;
  initialPhase: AgentHubControlPhase;
}) {
  const runner = makeRunner({ id: initial.sessionA.runnerId, hostGeneration: initial.sessionA.hostGeneration });
  const sessionB = initial.sessionB ?? makeSession({
    hubSessionId: 'hub-b',
    title: 'Session B',
    controlConnected: false,
    executionState: 'idle',
    currentTurnId: null,
  });

  let controlPhase: AgentHubControlPhase = initial.initialPhase;
  let sessions: RemoteSessionInfo[] = [initial.sessionA, sessionB];
  let optimisticPrompts: OptimisticRemotePrompt[] = [];

  const navigationEpochRef = { current: 1 };
  const sessionsRef = { current: sessions };
  const timersRef = { current: createTimerBag() };
  const idempotencyRef = { current: createIdempotencyGuard() };
  const onToastRef = { current: vi.fn() };

  const setControlPhase = vi.fn((next: SetStateAction<AgentHubControlPhase>) => {
    controlPhase = applyUpdater(controlPhase, next);
  });
  const setSessions = vi.fn((next: SetStateAction<RemoteSessionInfo[]>) => {
    sessions = applyUpdater(sessions, next);
    sessionsRef.current = sessions;
  });
  const setOptimisticPrompts = vi.fn((next: SetStateAction<OptimisticRemotePrompt[]>) => {
    optimisticPrompts = applyUpdater(optimisticPrompts, next);
  });

  const params: UseAgentHubActionsParams = {
    runners: [runner],
    sessionsRef,
    navigationEpochRef,
    activeSession: initial.sessionA,
    activeRunner: runner,
    canonicalItems: [],
    optimisticPrompts,
    setOptimisticPrompts,
    setSessions,
    setActiveTarget: vi.fn(),
    setControlPhase,
    setGlobalApprovals: vi.fn(),
    setGlobalQuestions: vi.fn(),
    refreshSnapshot: vi.fn(async () => {}),
    refreshActiveHistory: vi.fn(async () => {}),
    idempotencyRef,
    timersRef,
    onToastRef,
  };

  let captured!: ReturnType<typeof useAgentHubActions>;
  function Probe() {
    captured = useAgentHubActions(params);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));

  const switchToSessionB = (nextPhase: AgentHubControlPhase = sessionB.controlConnected ? 'controlled' : 'readonly') => {
    navigationEpochRef.current += 1;
    controlPhase = nextPhase;
  };

  return {
    actions: captured,
    navigationEpochRef,
    sessionsRef,
    timersRef,
    setControlPhase,
    setSessions,
    setOptimisticPrompts,
    switchToSessionB,
    getControlPhase: () => controlPhase,
    getSessions: () => sessions,
    getOptimisticPrompts: () => optimisticPrompts,
    cleanup: () => timersRef.current.clearAll(),
  };
}

describe('useAgentHubActions navigation epoch controlPhase guards', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    { label: 'resolves', response: () => Response.json({ receipt: { status: 'accepted' } }) },
    { label: 'fails with error response', response: () => Response.json({ error: 'command_rejected' }, { status: 400 }) },
    { label: 'rejects network fetch', response: () => Promise.reject(new Error('network_down')) },
  ])('leaves newly selected session controlPhase unchanged when sendSessionCommand(interrupt) $label after session switch', async ({ response }) => {
    const deferred = createDeferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => deferred.promise));

    const h = createHarness({
      sessionA: makeSession({ hubSessionId: 'hub-a', controlConnected: true }),
      sessionB: makeSession({ hubSessionId: 'hub-b', controlConnected: false }),
      initialPhase: 'controlled',
    });
    cleanups.push(h.cleanup);

    const pending = h.actions.sendSessionCommand({ action: 'interrupt' }, '中断');
    expect(h.getControlPhase()).toBe('interrupting');

    // Simulate selectRemoteSession to Session B (readonly) while interrupt is in flight
    h.switchToSessionB('readonly');
    h.setControlPhase.mockClear();

    deferred.resolve(response());
    await pending;

    expect(h.setControlPhase).not.toHaveBeenCalled();
    expect(h.getControlPhase()).toBe('readonly');
  });

  it.each([
    { preAwait: true, live: false, expected: 'readonly' as const },
    { preAwait: false, live: true, expected: 'controlled' as const },
  ])('reads live controlConnected ($preAwait -> $live) from sessionsRef on sendSessionCommand failure without switch', async ({ preAwait, live, expected }) => {
    const deferred = createDeferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => deferred.promise));

    const sessionA = makeSession({ hubSessionId: 'hub-a', controlConnected: preAwait });
    const h = createHarness({
      sessionA,
      initialPhase: preAwait ? 'controlled' : 'readonly',
    });
    cleanups.push(h.cleanup);

    const pending = h.actions.sendSessionCommand({ action: 'interrupt' }, '中断');
    expect(h.getControlPhase()).toBe('interrupting');

    // Simulate live session snapshot updating controlConnected during the await
    h.sessionsRef.current = h.sessionsRef.current.map((s) =>
      s.hubSessionId === 'hub-a' ? { ...s, controlConnected: live } : s,
    );

    deferred.resolve(Response.json({ error: 'command_rejected' }, { status: 400 }));
    const ok = await pending;

    expect(ok).toBe(false);
    expect(h.getControlPhase()).toBe(expected);
  });

  it.each([
    {
      label: 'resolves',
      response: () => Response.json({ receipt: { status: 'accepted', result: { turn: { id: 'turn-99' } } } }),
      expectedPromptStatus: 'sent' as const,
      expectedSessionControl: true,
    },
    {
      label: 'fails with error response',
      response: () => Response.json({ error: 'native_writer_busy' }, { status: 409 }),
      expectedPromptStatus: 'failed' as const,
      expectedSessionControl: false,
    },
    {
      label: 'rejects network fetch',
      response: () => Promise.reject(new Error('offline')),
      expectedPromptStatus: 'failed' as const,
      expectedSessionControl: false,
    },
  ])('leaves newly selected session controlPhase unchanged when sendOptimisticPrompt $label after session switch while keeping background updates', async ({ response, expectedPromptStatus, expectedSessionControl }) => {
    const deferred = createDeferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => deferred.promise));

    const h = createHarness({
      sessionA: makeSession({ hubSessionId: 'hub-a', controlConnected: false, currentTurnId: null }),
      sessionB: makeSession({ hubSessionId: 'hub-b', controlConnected: false, currentTurnId: null }),
      initialPhase: 'readonly',
    });
    cleanups.push(h.cleanup);

    const pending = h.actions.sendOptimisticPrompt('hello world', true);
    expect(h.getControlPhase()).toBe('acquiring');

    // Simulate selectRemoteSession to Session B (readonly) while prompt is in flight
    h.switchToSessionB('readonly');
    h.setControlPhase.mockClear();

    deferred.resolve(response());
    await pending;

    expect(h.setControlPhase).not.toHaveBeenCalled();
    expect(h.getControlPhase()).toBe('readonly');

    // Non-FSM background updates must remain intact for Session A
    const promptA = h.getOptimisticPrompts().find((p) => p.hubSessionId === 'hub-a');
    expect(promptA?.status).toBe(expectedPromptStatus);
    const updatedA = h.getSessions().find((s) => s.hubSessionId === 'hub-a');
    expect(updatedA?.controlConnected).toBe(expectedSessionControl);
  });

  it.each([
    { preAwait: false, live: true, expected: 'controlled' as const },
    { preAwait: true, live: false, expected: 'readonly' as const },
  ])('reads live controlConnected ($preAwait -> $live) from sessionsRef on sendOptimisticPrompt failure without switch', async ({ preAwait, live, expected }) => {
    const deferred = createDeferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => deferred.promise));

    const sessionA = makeSession({ hubSessionId: 'hub-a', controlConnected: preAwait, currentTurnId: null });
    const h = createHarness({
      sessionA,
      initialPhase: preAwait ? 'controlled' : 'readonly',
    });
    cleanups.push(h.cleanup);

    const pending = h.actions.sendOptimisticPrompt('retry me', true);

    // Simulate live session snapshot updating controlConnected during the await
    h.sessionsRef.current = h.sessionsRef.current.map((s) =>
      s.hubSessionId === 'hub-a' ? { ...s, controlConnected: live } : s,
    );

    deferred.resolve(Response.json({ error: 'command_rejected' }, { status: 400 }));
    const ok = await pending;

    expect(ok).toBe(false);
    expect(h.getControlPhase()).toBe(expected);
  });
});
