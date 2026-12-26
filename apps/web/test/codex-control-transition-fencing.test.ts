/**
 * Behavioral Regression Suite for Codex Control Transition, Intermediate Release Binding,
 * and Receipt Acceptance Fencing (`codex-control-transition-fencing.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { createIdempotencyGuard, readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';
import { createTimerBag } from '../src/state/ephemeralStores';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: unknown[] }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  stateIdx: number;
  refIdx: number;
  cbIdx: number;
  effIdx: number;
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
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effIdx++;
      const prev = h.effects[idx];
      if (!prev || !deps || !depsEqual(prev.deps, deps)) {
        prev?.cleanup?.();
        const cleanup = fn();
        h.effects[idx] = { fn, deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
    },
  };
});

import {
  applyConfirmedControlWithOutcome,
  commitConfirmedControl,
  isAlreadyConvergedControl,
  resolveCodexControlView,
  resolveSessionControlTransition,
  type SessionControlEffectSnapshot,
} from '../src/lib/codexControlView';
import { releaseSessionControl, type ConfirmedControlSession } from '../src/lib/codexTakeover';
import { useSessionControl } from '../src/components/AgentHubControlStrip';
import { useAgentHubActions } from '../src/state/useAgentHubActions';

function createHookHarness(): HookHarness {
  return { states: [], refs: [], callbacks: [], effects: [], stateIdx: 0, refIdx: 0, cbIdx: 0, effIdx: 0 };
}

function renderHook<T>(h: HookHarness, renderFn: () => T): T {
  harnessBox.current = h;
  h.stateIdx = 0;
  h.refIdx = 0;
  h.cbIdx = 0;
  h.effIdx = 0;
  try {
    return renderFn();
  } finally {
    harnessBox.current = null;
  }
}

const threadId = '019d7000-0000-7000-8000-000000000101';
const runner: RemoteRunnerInfo = {
  id: 'pc',
  deviceName: 'workstation',
  online: true,
  hostGeneration: 'g1',
  sessionRelease: true,
  codexSessionControl: true,
  hasFullDiscovery: true,
  workspaces: [{ id: 'ws-1', label: 'Osmat', path: '/repo/osmat' }],
  candidates: [{
    provider: 'codex',
    providerSessionId: threadId,
    title: 'Codex Task',
    workspacePath: '/repo/osmat',
    executionState: 'idle',
    desktopActive: false,
    resumable: true,
  }],
};

const baseSession: RemoteSessionInfo = {
  runnerId: 'pc',
  hubSessionId: 'hub-1',
  title: 'Codex Task',
  agent: 'codex',
  workspacePath: '/repo/osmat',
  executionState: 'idle',
  controlConnected: false,
  online: true,
  hostGeneration: 'g1',
  currentTurnId: null,
  providerSessionId: threadId,
  desktopActive: false,
  lastEventAtMs: 1_700_000_000_000,
};

function makeLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    removeItem: (k: string) => { store.delete(k); },
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
  };
}

describe('Codex control transition convergence, release settling, and receipt fencing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    harnessBox.current = null;
  });

  it('converges acquire and release transitions when SSE reports target ownership outside releasing_control', () => {
    const idleReadonly: SessionControlEffectSnapshot = {
      runnerId: 'pc',
      hubSessionId: 'hub-1',
      providerSessionId: threadId,
      visible: true,
      generation: 'g1',
      controlConnected: false,
      executionState: 'idle',
      currentTurnId: null,
      desktopActive: false,
    };

    // Acquire converges when SSE delivers controlConnected: true outside releasing_control.
    expect(resolveSessionControlTransition(
      idleReadonly,
      { ...idleReadonly, controlConnected: true, executionState: 'idle' },
      true,
      'acquire',
    )).toEqual({
      abortActive: true,
      clearProgress: true,
      notice: 'clear',
      clearReleased: true,
      converged: true,
    });

    // Release must NOT converge while executionState is still releasing_control.
    const controlled = { ...idleReadonly, controlConnected: true, executionState: 'idle' };
    const releasing = { ...idleReadonly, controlConnected: false, executionState: 'releasing_control' };
    expect(resolveSessionControlTransition(controlled, releasing, true, 'release')).toEqual({
      abortActive: false,
      clearProgress: false,
      notice: 'clear',
      clearReleased: false,
    });

    // Release converges once executionState exits releasing_control with controlConnected: false.
    expect(resolveSessionControlTransition(releasing, idleReadonly, true, 'release')).toEqual({
      abortActive: true,
      clearProgress: true,
      notice: 'clear',
      clearReleased: false,
      converged: true,
    });

    // Workstation generation bump still alerts restart rather than falsely converging release.
    expect(resolveSessionControlTransition(
      controlled,
      { ...idleReadonly, generation: 'g2' },
      true,
      'release',
    )).toEqual({
      abortActive: true,
      clearProgress: true,
      notice: 'restart',
      clearReleased: false,
    });
  });

  it('aborts lagging acquire silently on early SSE ownership without cancel toast or error notice, while user stop still toasts', async () => {
    const h = createHookHarness();
    const pushToast = vi.fn();
    let capturedSignal: AbortSignal | null = null;
    let rejectPending!: (err: unknown) => void;
    const hub = {
      activeRunner: runner,
      cmdBusy: false,
      pushToast,
      selectRemoteSession: vi.fn(),
      changeSessionControl: vi.fn((_mode: 'acquire' | 'release', signal: AbortSignal) => {
        capturedSignal = signal;
        return new Promise<string | undefined>((_resolve, reject) => {
          rejectPending = reject;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }),
    } as unknown as AgentHubGlobalStore;

    let session: RemoteSessionInfo = { ...baseSession, controlConnected: false };
    let control = renderHook(h, () => useSessionControl(hub, session, true, true));

    // Start acquire; HTTP request remains pending.
    const acquirePromise = control.start('acquire');
    control = renderHook(h, () => useSessionControl(hub, session, true, true));
    expect(control.pending).toBe(true);
    expect(capturedSignal?.aborted).toBe(false);

    // SSE delivers ownership before HTTP receipt returns.
    session = { ...session, controlConnected: true, executionState: 'idle' };
    control = renderHook(h, () => useSessionControl(hub, session, true, true));
    expect(capturedSignal?.aborted).toBe(true);

    // Re-render to observe cleared progress and unlocked composer writes.
    control = renderHook(h, () => useSessionControl(hub, session, true, true));
    expect(control.pending).toBe(false);
    expect(control.notice).toBe('');
    await acquirePromise;
    expect(pushToast).not.toHaveBeenCalled();

    const view = resolveCodexControlView({
      session,
      runner,
      sessions: [session],
      controlPhase: 'controlled',
      browserOnline: true,
      fromCache: false,
      isEn: true,
      waiting: false,
      isRemoteRunning: false,
      releasing: false,
      hasQueued: false,
      hasPendingOptimisticPrompt: false,
      cmdBusy: false,
      controlPending: control.pending,
      controlNotice: control.notice,
      controlReleased: control.released,
    });
    expect(view.canDeliverNow).toBe(true);
    expect(view.canEnqueuePrompt).toBe(true);
    expect(view.interventionsBlocked).toBe(false);

    // User-initiated Stop waiting must still emit the cancel toast.
    const releasePromise = control.start('release');
    control = renderHook(h, () => useSessionControl(hub, session, true, true));
    expect(control.pending).toBe(true);
    control.stop();
    await releasePromise;
    expect(pushToast).toHaveBeenCalledWith('Stopped waiting. Refreshing status.');
    expect(rejectPending).toBeDefined();
  });

  it('propagates intermediate releasing_control binding before settling so Stop waiting stays in releasing phase', async () => {
    const controlled: RemoteSessionInfo = { ...baseSession, controlConnected: true, executionState: 'idle' };
    const intermediates: ConfirmedControlSession[] = [];
    const phases: string[] = [];

    vi.stubGlobal('fetch', async (_url: string, options?: RequestInit) => {
      const { client_cmd_id } = JSON.parse(String(options?.body ?? '{}'));
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: {
            binding: {
              hub_session_id: 'hub-1',
              host_generation: 'g1',
              provider_session_id: threadId,
              control_connected: false,
              execution_state: 'releasing_control',
              current_turn_id: null,
            },
          },
        },
      });
    });

    // Direct releaseSessionControl emits intermediate binding before progress('settling').
    const directAbort = new AbortController();
    await expect(
      releaseSessionControl(
        controlled,
        directAbort.signal,
        (phase) => {
          phases.push(phase);
          if (phase === 'settling') directAbort.abort();
        },
        (binding) => {
          intermediates.push(binding);
          expect(phases).not.toContain('settling');
        },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(intermediates).toHaveLength(1);
    expect(intermediates[0]).toMatchObject({
      hubSessionId: 'hub-1',
      controlConnected: false,
      executionState: 'releasing_control',
    });

    // Wired through useAgentHubActions: cancel during settling keeps controlPhase === 'releasing'.
    const h = createHookHarness();
    const sessionsRef = { current: [controlled] };
    const setSessions = vi.fn((updater: RemoteSessionInfo[] | ((prev: RemoteSessionInfo[]) => RemoteSessionInfo[])) => {
      sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
    });
    const setControlPhase = vi.fn();
    const actions = renderHook(h, () => useAgentHubActions({
      runners: [runner],
      sessionsRef,
      navigationEpochRef: { current: 1 },
      activeSession: controlled,
      activeRunner: runner,
      canonicalItems: [],
      optimisticPrompts: [],
      setOptimisticPrompts: vi.fn(),
      setSessions,
      setActiveTarget: vi.fn(),
      setControlPhase,
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: createTimerBag() },
      onToastRef: { current: vi.fn() },
    }));

    const ac = new AbortController();
    await expect(
      actions.changeSessionControl('release', ac.signal, (phase) => {
        if (phase === 'settling') ac.abort();
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(sessionsRef.current[0]).toMatchObject({
      controlConnected: false,
      executionState: 'releasing_control',
    });
    expect(setControlPhase.mock.calls.at(-1)?.[0]).toBe('releasing');
  });

  it('rejects fenced stale confirmations without migrating drafts, migrating failed prompts, dispatching CMD_OK, or returning ownerId', async () => {
    const storage = makeLocalStorageStub();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', {
      localStorage: storage,
      location: { origin: 'http://127.0.0.1', pathname: '/' },
    });
    const draftScope = 'remote-test-scope';
    const remoteDraftKey = 'remote:pc:hub-1';
    const siblingDraftKey = 'remote:pc:hub-sibling';
    writeSessionDraft(remoteDraftKey, 'keep-this-draft', draftScope);

    const newerSibling: RemoteSessionInfo = {
      ...baseSession,
      hubSessionId: 'hub-sibling',
      controlConnected: false,
      executionState: 'idle',
      bindingStateAtMs: Date.now() + 60_000,
    };

    // Pure acceptance helper reports accepted: false when fenced by newer bindingStateAtMs.
    const fencedOutcome = applyConfirmedControlWithOutcome(
      [baseSession, newerSibling],
      'pc',
      {
        hubSessionId: 'hub-sibling',
        hostGeneration: 'g1',
        providerSessionId: threadId,
        controlConnected: true,
        executionState: 'idle',
        currentTurnId: null,
      },
      Date.now(),
    );
    expect(fencedOutcome.accepted).toBe(false);

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/sessions')) {
        return Response.json({
          runners: [{
            runner_id: 'pc',
            online: true,
            hello: {
              host_generation: 'g1',
              discovery: {
                candidates: [{
                  provider_session_id: threadId,
                  provider: 'codex',
                  desktop_active: false,
                  execution_state: 'idle',
                }],
              },
            },
          }],
          sessions: [
            {
              runner_id: 'pc',
              provider: 'codex',
              online: true,
              binding: {
                hub_session_id: 'hub-1',
                provider_session_id: threadId,
                workspace_path: '/repo/osmat',
                host_generation: 'g1',
                execution_state: 'idle',
                control_connected: false,
                current_turn_id: null,
              },
            },
            {
              runner_id: 'pc',
              provider: 'codex',
              online: true,
              binding: {
                hub_session_id: 'hub-sibling',
                provider_session_id: threadId,
                workspace_path: '/repo/osmat',
                host_generation: 'g1',
                execution_state: 'idle',
                control_connected: true,
                current_turn_id: null,
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const h = createHookHarness();
    const sessionsRef = { current: [baseSession, newerSibling] };
    const setSessions = vi.fn();
    let prompts: OptimisticRemotePrompt[] = [{
      id: 'p1',
      runnerId: 'pc',
      hubSessionId: 'hub-1',
      text: 'pending message',
      createdAt: 1,
      status: 'failed',
      errorCode: 'native_writer_busy',
    }];
    const setOptimisticPrompts = vi.fn((updater: OptimisticRemotePrompt[] | ((prev: OptimisticRemotePrompt[]) => OptimisticRemotePrompt[])) => {
      prompts = typeof updater === 'function' ? updater(prompts) : updater;
    });
    const setControlPhase = vi.fn();
    const flushDraft = vi.fn();
    const migrateAttachments = vi.fn();

    const actions = renderHook(h, () => useAgentHubActions({
      runners: [runner],
      sessionsRef,
      navigationEpochRef: { current: 1 },
      activeSession: baseSession,
      activeRunner: runner,
      canonicalItems: [],
      optimisticPrompts: prompts,
      setOptimisticPrompts,
      setSessions,
      setActiveTarget: vi.fn(),
      setControlPhase,
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: createTimerBag() },
      onToastRef: { current: vi.fn() },
      draftScope,
      migrateAttachments,
    }));

    const ownerId = await actions.changeSessionControl('acquire', new AbortController().signal, vi.fn(), flushDraft);
    expect(ownerId).toBeUndefined();
    expect(setSessions).not.toHaveBeenCalled();
    expect(flushDraft).not.toHaveBeenCalled();
    expect(migrateAttachments).not.toHaveBeenCalled();
    expect(readSessionDraft(remoteDraftKey, draftScope)).toBe('keep-this-draft');
    expect(readSessionDraft(siblingDraftKey, draftScope)).toBe('');
    expect(prompts[0]?.hubSessionId).toBe('hub-1');
    expect(setControlPhase.mock.calls.at(-1)?.[0]).toBe('readonly');
  });

  it('accepts already-converged acquire and release receipts without mutating newer bindingStateAtMs, while rejecting conflicting newer states', async () => {
    const newerAt = Date.now() + 60_000;
    const confirmedAt = Date.now();
    const convergedAcquired: RemoteSessionInfo = {
      ...baseSession,
      controlConnected: true,
      executionState: 'idle',
      desktopActive: false,
      currentTurnId: null,
      bindingStateAtMs: newerAt,
    };
    const acquiredList = [convergedAcquired];
    const acqBinding = {
      hubSessionId: 'hub-1',
      hostGeneration: 'g1',
      providerSessionId: threadId.toUpperCase(),
      controlConnected: true,
      executionState: 'idle',
      currentTurnId: null,
    };
    expect(isAlreadyConvergedControl(acquiredList, 'pc', acqBinding)).toBe(true);
    const acqOutcome = applyConfirmedControlWithOutcome(acquiredList, 'pc', acqBinding, confirmedAt);
    expect(acqOutcome.accepted).toBe(true);
    expect(acqOutcome.sessions).toBe(acquiredList);
    expect(acqOutcome.sessions[0]?.bindingStateAtMs).toBe(newerAt);

    const setSessionsSpy = vi.fn();
    const sessionsRef = { current: acquiredList };
    expect(commitConfirmedControl(sessionsRef, setSessionsSpy, 'pc', { ...acqBinding, confirmedAt })).toBe(true);
    expect(setSessionsSpy).not.toHaveBeenCalled();
    expect(sessionsRef.current).toBe(acquiredList);

    const convergedReleased: RemoteSessionInfo = {
      ...baseSession,
      controlConnected: false,
      executionState: 'unknown',
      desktopActive: false,
      currentTurnId: null,
      bindingStateAtMs: newerAt,
    };
    const releasedList = [convergedReleased];
    const relBinding = { ...acqBinding, controlConnected: false, executionState: 'unknown' };
    expect(isAlreadyConvergedControl(releasedList, 'pc', relBinding)).toBe(true);
    const relOutcome = applyConfirmedControlWithOutcome(releasedList, 'pc', relBinding, confirmedAt);
    expect(relOutcome.accepted).toBe(true);
    expect(relOutcome.sessions).toBe(releasedList);
    expect(relOutcome.sessions[0]?.bindingStateAtMs).toBe(newerAt);

    // Conflicting newer states and intermediate states must NOT be treated as converged.
    for (const conflict of [
      { ...convergedAcquired, controlConnected: false },
      { ...convergedAcquired, currentTurnId: 'turn-2' },
      { ...convergedAcquired, executionState: 'running' },
      { ...convergedAcquired, desktopActive: true },
      { ...convergedAcquired, hostGeneration: 'g2' },
    ]) {
      expect(applyConfirmedControlWithOutcome([conflict], 'pc', acqBinding, confirmedAt).accepted).toBe(false);
    }
    for (const conflict of [
      { ...convergedReleased, controlConnected: true },
      { ...convergedReleased, desktopActive: true },
      { ...convergedReleased, executionState: 'running' },
      { ...convergedReleased, currentTurnId: 'turn-2' },
    ]) {
      expect(applyConfirmedControlWithOutcome([conflict], 'pc', relBinding, confirmedAt).accepted).toBe(false);
    }
    expect(isAlreadyConvergedControl([{ ...convergedReleased, executionState: 'releasing_control' }], 'pc', relBinding)).toBe(false);
    expect(isAlreadyConvergedControl([{ ...convergedReleased, executionState: 'connecting' }], 'pc', relBinding)).toBe(false);

    // End-to-end: SSE-before-receipt sibling takeover migrates drafts/prompts and returns ownerId.
    const storage = makeLocalStorageStub();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', { localStorage: storage, location: { origin: 'http://127.0.0.1', pathname: '/' } });
    const fromDraftKey = 'ah:pc::hub-1';
    const toDraftKey = 'ah:pc::hub-sibling';
    const convergedSibling: RemoteSessionInfo = {
      ...baseSession,
      hubSessionId: 'hub-sibling',
      controlConnected: true,
      executionState: 'idle',
      desktopActive: false,
      bindingStateAtMs: newerAt,
    };
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url.endsWith('/sessions')) {
        return Response.json({
          runners: [{
            runner_id: 'pc', online: true,
            hello: { host_generation: 'g1', discovery: { candidates: [{ provider_session_id: threadId, provider: 'codex', desktop_active: false, execution_state: 'idle' }] } },
          }],
          sessions: [
            { runner_id: 'pc', provider: 'codex', online: true, binding: { hub_session_id: 'hub-1', provider_session_id: threadId, workspace_path: '/repo/osmat', host_generation: 'g1', execution_state: 'idle', control_connected: false, current_turn_id: null } },
            { runner_id: 'pc', provider: 'codex', online: true, binding: { hub_session_id: 'hub-sibling', provider_session_id: threadId, workspace_path: '/repo/osmat', host_generation: 'g1', execution_state: 'idle', control_connected: true, current_turn_id: null } },
          ],
        });
      }
      const { client_cmd_id } = JSON.parse(String(options?.body ?? '{}'));
      return Response.json({
        receipt: {
          client_cmd_id, status: 'accepted',
          result: { binding: { hub_session_id: 'hub-1', provider_session_id: threadId, workspace_path: '/repo/osmat', host_generation: 'g1', execution_state: 'unknown', control_connected: false, current_turn_id: null } },
        },
      });
    });

    const h = createHookHarness();
    const acqSessionsRef = { current: [baseSession, convergedSibling] };
    const acqSetSessions = vi.fn();
    let prompts: OptimisticRemotePrompt[] = [{
      id: 'p1', runnerId: 'pc', hubSessionId: 'hub-1', text: 'retry me', createdAt: 1, status: 'failed', errorCode: 'native_writer_busy',
    }];
    const setOptimisticPrompts = vi.fn((u: OptimisticRemotePrompt[] | ((p: OptimisticRemotePrompt[]) => OptimisticRemotePrompt[])) => {
      prompts = typeof u === 'function' ? u(prompts) : u;
    });
    const migrateAttachments = vi.fn();
    const actions = renderHook(h, () => useAgentHubActions({
      runners: [runner], sessionsRef: acqSessionsRef, navigationEpochRef: { current: 1 },
      activeSession: baseSession, activeRunner: runner, canonicalItems: [], optimisticPrompts: prompts,
      setOptimisticPrompts, setSessions: acqSetSessions, setActiveTarget: vi.fn(), setControlPhase: vi.fn(),
      setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(), refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}), idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: createTimerBag() }, onToastRef: { current: vi.fn() }, migrateAttachments,
    }));

    const ownerId = await actions.changeSessionControl('acquire', new AbortController().signal, vi.fn(), () => writeSessionDraft(fromDraftKey, 'carry me'));
    expect(ownerId).toBe('hub-sibling');
    expect(acqSetSessions).not.toHaveBeenCalled();
    expect(acqSessionsRef.current[1]?.bindingStateAtMs).toBe(newerAt);
    expect(readSessionDraft(toDraftKey)).toBe('carry me');
    expect(readSessionDraft(fromDraftKey)).toBe('');
    expect(prompts[0]?.hubSessionId).toBe('hub-sibling');
    expect(migrateAttachments).toHaveBeenCalledWith({ runnerId: 'pc', hubSessionId: 'hub-1' }, { runnerId: 'pc', hubSessionId: 'hub-sibling' });

    // End-to-end: SSE-before-receipt same-session release returns hubSessionId without mutating sessions.
    const relH = createHookHarness();
    const relSessionsRef = { current: [convergedReleased] };
    const relSetSessions = vi.fn();
    const relActions = renderHook(relH, () => useAgentHubActions({
      runners: [runner], sessionsRef: relSessionsRef, navigationEpochRef: { current: 1 },
      activeSession: { ...baseSession, controlConnected: true, executionState: 'idle' }, activeRunner: runner,
      canonicalItems: [], optimisticPrompts: [], setOptimisticPrompts: vi.fn(), setSessions: relSetSessions,
      setActiveTarget: vi.fn(), setControlPhase: vi.fn(), setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}), refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() }, timersRef: { current: createTimerBag() },
      onToastRef: { current: vi.fn() },
    }));
    const releasedId = await relActions.changeSessionControl('release', new AbortController().signal, vi.fn());
    expect(releasedId).toBe('hub-1');
    expect(relSetSessions).not.toHaveBeenCalled();
    expect(relSessionsRef.current[0]?.bindingStateAtMs).toBe(newerAt);
  });

  it('requires isIdleState for canRelease across non-Codex agents (claude, gemini, opencode)', () => {
    const viewFor = (agent: string, executionState: string) => resolveCodexControlView({
      session: { ...baseSession, agent, controlConnected: true, executionState },
      runner,
      sessions: [],
      controlPhase: 'controlled',
      browserOnline: true,
      fromCache: false,
      isEn: true,
      waiting: false,
      isRemoteRunning: false,
      releasing: false,
      hasQueued: false,
      hasPendingOptimisticPrompt: false,
      cmdBusy: false,
      controlPending: false,
      controlNotice: '',
      controlReleased: false,
    });

    for (const agent of ['claude', 'gemini', 'opencode']) {
      expect(viewFor(agent, 'unknown').canRelease).toBe(false);
      expect(viewFor(agent, 'connecting').canRelease).toBe(false);
      expect(viewFor(agent, 'idle').canRelease).toBe(true);
      expect(viewFor(agent, 'completed').canRelease).toBe(true);
      expect(viewFor(agent, 'error').canRelease).toBe(true);
    }
  });

  it('guards launchingKey cleanup in launchWorkspaceSession against clobbering another workstation resumeCandidate', async () => {
    const runnerA: RemoteRunnerInfo = { ...runner, id: 'pc-a', hostGeneration: 'ga', candidates: [] };
    const runnerB: RemoteRunnerInfo = { ...runner, id: 'pc-b', hostGeneration: 'gb', candidates: [] };
    const candB = {
      provider: 'claude',
      providerSessionId: 'cand-b-123',
      title: 'Claude Resume',
      workspacePath: '/repo/osmat',
      executionState: 'idle',
      desktopActive: false,
      resumable: true,
    };

    let resolveA!: (res: Response) => void;
    let resolveB!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((url: string, options?: RequestInit) => {
      const body = JSON.parse(String(options?.body ?? '{}'));
      if (url.includes('/pc-a/')) {
        return new Promise<Response>((resolve) => {
          resolveA = (r) => resolve(r);
          void body;
        });
      }
      return new Promise<Response>((resolve) => {
        resolveB = (r) => resolve(r);
      });
    }));

    const h = createHookHarness();
    const sessionsRef = { current: [] as RemoteSessionInfo[] };
    const renderActions = () => renderHook(h, () => useAgentHubActions({
      runners: [runnerA, runnerB],
      sessionsRef,
      navigationEpochRef: { current: 1 },
      activeSession: null,
      activeRunner: null,
      canonicalItems: [],
      optimisticPrompts: [],
      setOptimisticPrompts: vi.fn(),
      setSessions: vi.fn(),
      setActiveTarget: vi.fn(),
      setControlPhase: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: createTimerBag() },
      onToastRef: { current: vi.fn() },
    }));

    let api = renderActions();
    const launchPromise = api.launchWorkspaceSession(runnerA, '/repo/osmat', 'Osmat', { agentType: 'codex' });
    api = renderActions();
    expect(api.launchingKey).toBe('pc-a');

    const resumePromise = api.resumeCandidate(runnerB, candB);
    api = renderActions();
    expect(api.launchingKey).toBe('cand-b-123');

    // Workstation A finishes while Workstation B is still resuming: launchingKey must stay on Workstation B.
    resolveA(Response.json({ receipt: { status: 'accepted', result: {} } }));
    await launchPromise;
    api = renderActions();
    expect(api.launchingKey).toBe('cand-b-123');

    // Workstation B finishes: launchingKey clears cleanly.
    resolveB(Response.json({ receipt: { status: 'rejected', code: 'session_not_found' } }));
    await resumePromise;
    api = renderActions();
    expect(api.launchingKey).toBeNull();
  });
});
