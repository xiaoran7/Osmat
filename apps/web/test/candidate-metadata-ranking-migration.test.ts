/**
 * Regression tests for Codex candidate connect metadata, sibling ranking, shared hub migration,
 * and scoped `launchingKey` cleanup.
 * Author: Tanner
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { stateSlots, refSlots, resetHookHarness } = vi.hoisted(() => {
  const stateSlots: Array<{ value: unknown; setter: (next: unknown) => void }> = [];
  const refSlots: Array<{ current: unknown }> = [];
  return {
    stateSlots,
    refSlots,
    resetHookHarness: () => {
      stateSlots.length = 0;
      refSlots.length = 0;
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  let sIdx = 0;
  let rIdx = 0;
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const idx = sIdx++;
      if (!stateSlots[idx]) {
        const initVal = typeof initial === 'function' ? (initial as () => T)() : initial;
        const slot = {
          value: initVal as unknown,
          setter: (updater: unknown) => {
            slot.value = typeof updater === 'function' ? (updater as (p: unknown) => unknown)(slot.value) : updater;
          },
        };
        stateSlots[idx] = slot;
      }
      return [stateSlots[idx]!.value as T, stateSlots[idx]!.setter] as const;
    },
    useRef: <T>(initial: T) => {
      const idx = rIdx++;
      if (!refSlots[idx]) refSlots[idx] = { current: initial };
      return refSlots[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    __resetCursor: () => {
      sIdx = 0;
      rIdx = 0;
    },
  };
});

import * as ReactMod from 'react';
import type {
  RemoteDiscoveryCandidate,
  RemoteEventEnvelope,
  RemoteRunnerInfo,
  RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import { enrichSessionsWithRunners, resolveCandidateConnectPlan } from '../src/lib/agenthubSessionTree';
import { resolveCodexControlView } from '../src/lib/codexControlView';
import { idleCodexBinding } from '../src/lib/codexTakeover';
import {
  buildResolvedCandidateSession,
  createOptimisticCandidateSession,
  migrateRemoteHubIdentityState,
} from '../src/lib/remoteCandidateConnect';
import {
  clearCachedRemoteSessionEvents,
  getCachedRemoteSessionEvents,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';
import {
  useAgentHubActions,
  type ActiveRemoteTarget,
  type UseAgentHubActionsParams,
} from '../src/state/useAgentHubActions';
import { buildSessionDraftScopeKey, type DraftScopeIdentity } from '../src/state/useSharedDraft';
import { createIdempotencyGuard, readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

const CODEX_THREAD_ID = '01234567-1234-4321-9123-123456789abc';
const WORKSPACE_ID = 'ws-osmat-0123456789abcdef';

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() { return store.size; },
  };
  vi.stubGlobal('window', {
    localStorage: storage,
    sessionStorage: storage,
    location: { origin: 'https://osmat.local', hostname: 'osmat.local', protocol: 'https:', pathname: '/', port: '' },
  });
  vi.stubGlobal('localStorage', storage);
  return store;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'pc-1',
    online: true,
    hostGeneration: 'gen-2',
    workspaces: [WORKSPACE_ID],
    workspaceLabels: { [WORKSPACE_ID]: 'D:/Workspace/Osmat' },
    remoteFsSupported: true,
    codexSessionControl: true,
    candidates: [],
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<RemoteDiscoveryCandidate> = {}): RemoteDiscoveryCandidate {
  return {
    provider: 'codex',
    providerSessionId: CODEX_THREAD_ID,
    workspacePath: WORKSPACE_ID,
    title: 'Fix candidate resume',
    executionState: 'idle',
    desktopActive: false,
    lastActivityAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'pc-1',
    hubSessionId: 'hub-1',
    hostGeneration: 'gen-2',
    title: 'Fix candidate resume',
    agent: 'codex',
    workspacePath: WORKSPACE_ID,
    executionState: 'idle',
    controlConnected: false,
    online: true,
    providerSessionId: CODEX_THREAD_ID,
    currentTurnId: null,
    lastActivityAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function renderActions(params: UseAgentHubActionsParams) {
  (ReactMod as unknown as { __resetCursor: () => void }).__resetCursor();
  return useAgentHubActions(params);
}

describe('Candidate metadata preservation, sibling ranking, hub migration, and launchingKey scoping', () => {
  beforeEach(() => {
    resetHookHarness();
    vi.unstubAllGlobals();
    installMemoryLocalStorage();
    clearCachedRemoteSessionEvents();
  });

  it('preserves currentTurnId (null, active string, and omitted fallback) and enables idle Codex takeover in 20/20 runs', () => {
    const cand = makeCandidate();
    const runner = makeRunner({ candidates: [cand] });
    const initial = createOptimisticCandidateSession(runner, cand, CODEX_THREAD_ID);

    let takeoverBlocked = 0;
    for (let i = 0; i < 20; i++) {
      const { resolvedSession } = buildResolvedCandidateSession({
        initial,
        runner,
        cand,
        targetHubId: CODEX_THREAD_ID,
        receiptBinding: {
          hub_session_id: CODEX_THREAD_ID,
          provider_session_id: CODEX_THREAD_ID,
          workspace_path: WORKSPACE_ID,
          host_generation: 'gen-2',
          execution_state: 'unknown',
          control_connected: false,
          current_turn_id: null,
        },
      });
      expect(resolvedSession.currentTurnId).toBeNull();
      const enriched = enrichSessionsWithRunners([resolvedSession], [runner])[0]!;
      expect(enriched.executionState).toBe('idle');
      const binding = idleCodexBinding(enriched, runner, [enriched]);
      const view = resolveCodexControlView({
        session: enriched,
        runner,
        sessions: [enriched],
        controlPhase: 'readonly',
        browserOnline: true,
        fromCache: false,
        isEn: false,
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
      if (!binding || !view.canTakeoverIdleCodex) takeoverBlocked += 1;
    }
    expect(takeoverBlocked).toBe(0);

    const activeTurn = buildResolvedCandidateSession({
      initial,
      runner,
      cand,
      targetHubId: CODEX_THREAD_ID,
      receiptBinding: {
        hub_session_id: CODEX_THREAD_ID,
        provider_session_id: CODEX_THREAD_ID,
        workspace_path: WORKSPACE_ID,
        host_generation: 'gen-2',
        execution_state: 'running',
        control_connected: true,
        current_turn_id: 'turn-42',
      },
    });
    expect(activeTurn.resolvedSession.currentTurnId).toBe('turn-42');

    const fallback = buildResolvedCandidateSession({
      initial: { ...initial, currentTurnId: 'turn-initial' },
      runner,
      cand,
      targetHubId: CODEX_THREAD_ID,
      receiptBinding: null,
    });
    expect(fallback.resolvedSession.currentTurnId).toBe('turn-initial');
  });

  it('ranks existing siblings by hostGeneration, controlConnected, non-stale state, and activity across 20/20 runs', () => {
    const cand = makeCandidate();
    const runner = makeRunner({ hostGeneration: 'gen-2', candidates: [cand] });

    const stalePreview = makeSession({
      hubSessionId: 'hub-stale-preview',
      hostGeneration: 'gen-1',
      controlConnected: true,
      executionState: 'unknown',
      lastActivityAtMs: 9_000,
    });
    const currentPreview = makeSession({
      hubSessionId: 'hub-current-preview',
      hostGeneration: 'gen-2',
      controlConnected: false,
      executionState: 'unknown',
      lastActivityAtMs: 8_000,
    });
    const activeOwner = makeSession({
      hubSessionId: 'hub-active-owner',
      hostGeneration: 'gen-2',
      controlConnected: true,
      executionState: 'idle',
      lastActivityAtMs: 5_000,
    });

    let wrongSibling = 0;
    for (let i = 0; i < 20; i++) {
      const ordered = i % 2 === 0
        ? [stalePreview, currentPreview, activeOwner]
        : [currentPreview, stalePreview, activeOwner];
      const plan = resolveCandidateConnectPlan({
        runner,
        candidate: cand,
        sessions: ordered,
        makeFallbackHubId: () => 'fallback-hub',
      });
      if (plan.kind !== 'existing' || plan.hubSessionId !== 'hub-active-owner') wrongSibling += 1;
    }
    expect(wrongSibling).toBe(0);

    const healthyIdle = makeSession({
      hubSessionId: 'hub-healthy-idle',
      hostGeneration: 'gen-2',
      controlConnected: false,
      executionState: 'idle',
      lastActivityAtMs: 4_000,
    });
    const newerHealthyIdle = makeSession({
      hubSessionId: 'hub-newer-idle',
      hostGeneration: 'gen-2',
      controlConnected: false,
      executionState: 'idle',
      lastActivityAtMs: 7_000,
    });
    const nonControlledPlan = resolveCandidateConnectPlan({
      runner,
      candidate: cand,
      sessions: [currentPreview, healthyIdle, newerHealthyIdle],
      makeFallbackHubId: () => 'fallback-hub',
    });
    expect(nonControlledPlan).toEqual({ kind: 'existing', hubSessionId: 'hub-newer-idle' });
  });

  it('migrates cached events, drafts (after flushDraft), and attachments via migrateRemoteHubIdentityState', () => {
    const scope: DraftScopeIdentity = { endpoint: 'https://gw.example.com', account: 'alice' };
    const fromKey = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-tmp' }, scope);
    const toKey = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-auth' }, scope);
    const callOrder: string[] = [];
    const migrateAttachments = vi.fn(() => { callOrder.push('attachments'); });
    const flushDraft = vi.fn(() => {
      callOrder.push('flush');
      writeSessionDraft(fromKey, 'flushed draft text');
    });

    const sampleEvent: RemoteEventEnvelope = {
      cursor: 1,
      runner_id: 'pc-1',
      hub_session_id: 'hub-tmp',
      kind: 'assistant_message',
      payload: { text: 'hello' },
    };
    setCachedRemoteSessionEvents('pc-1', 'hub-tmp', [sampleEvent], 1);

    expect(migrateRemoteHubIdentityState({
      runnerId: 'pc-1',
      fromHubSessionId: 'hub-tmp',
      toHubSessionId: 'hub-tmp',
      draftScope: scope,
      flushDraft,
      migrateAttachments,
    })).toBe(false);
    expect(flushDraft).not.toHaveBeenCalled();

    expect(migrateRemoteHubIdentityState({
      runnerId: 'pc-1',
      fromHubSessionId: 'hub-tmp',
      toHubSessionId: 'hub-auth',
      draftScope: scope,
      flushDraft,
      migrateAttachments,
    })).toBe(true);

    expect(callOrder).toEqual(['flush', 'attachments']);
    expect(readSessionDraft(fromKey)).toBe('');
    expect(readSessionDraft(toKey)).toBe('flushed draft text');
    expect(migrateAttachments).toHaveBeenCalledWith(
      { runnerId: 'pc-1', hubSessionId: 'hub-tmp' },
      { runnerId: 'pc-1', hubSessionId: 'hub-auth' },
    );
    expect(getCachedRemoteSessionEvents('pc-1', 'hub-auth')?.events[0]?.hub_session_id).toBe('hub-auth');
  });

  it('migrates drafts, attachments, and cached events when resumeCandidate resolves to a different authoritativeHubId', async () => {
    const scope: DraftScopeIdentity = { endpoint: 'https://gw.example.com', account: 'tanner' };
    const runner = makeRunner();
    const cand = makeCandidate({ providerSessionId: 'prov-switch-1' });
    const migrateAttachments = vi.fn();
    let sessions: RemoteSessionInfo[] = [];
    let activeTarget: ActiveRemoteTarget | null = null;
    const req = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => req.promise));

    const params: UseAgentHubActionsParams = {
      runners: [runner],
      sessionsRef: { current: sessions },
      navigationEpochRef: { current: 1 },
      activeSession: null,
      activeRunner: runner,
      canonicalItems: [],
      optimisticPrompts: [],
      setOptimisticPrompts: vi.fn(),
      setSessions: vi.fn((next) => {
        sessions = typeof next === 'function' ? next(sessions) : next;
      }),
      setActiveTarget: vi.fn((next) => {
        activeTarget = typeof next === 'function' ? next(activeTarget) : next;
      }),
      setControlPhase: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: { schedule: vi.fn(), clearAll: vi.fn() } },
      onToastRef: { current: vi.fn() },
      migrateAttachments,
      draftScope: scope,
    };

    const actions = renderActions(params);
    const pending = actions.resumeCandidate(runner, cand);

    const optimisticHubId = activeTarget!.hubSessionId;
    const optimisticDraftKey = buildSessionDraftScopeKey({ runnerId: runner.id, hubSessionId: optimisticHubId }, scope);
    writeSessionDraft(optimisticDraftKey, 'draft typed before connect receipt');
    setCachedRemoteSessionEvents(runner.id, optimisticHubId, [{
      cursor: 5,
      runner_id: runner.id,
      hub_session_id: optimisticHubId,
      kind: 'assistant_message',
      payload: { text: 'cached preview' },
    }], 5);

    req.resolve(Response.json({
      receipt: {
        status: 'accepted',
        result: {
          binding: {
            hub_session_id: 'hub-authoritative-99',
            provider_session_id: 'prov-switch-1',
            workspace_path: WORKSPACE_ID,
            host_generation: 'gen-2',
            execution_state: 'unknown',
            control_connected: false,
            current_turn_id: null,
          },
        },
      },
    }));

    const resolvedId = await pending;
    expect(resolvedId).toBe('hub-authoritative-99');
    expect(activeTarget).toEqual({ runnerId: runner.id, hubSessionId: 'hub-authoritative-99' });
    const authoritativeDraftKey = buildSessionDraftScopeKey(
      { runnerId: runner.id, hubSessionId: 'hub-authoritative-99' },
      scope,
    );
    expect(readSessionDraft(optimisticDraftKey)).toBe('');
    expect(readSessionDraft(authoritativeDraftKey)).toBe('draft typed before connect receipt');
    expect(migrateAttachments).toHaveBeenCalledWith(
      { runnerId: runner.id, hubSessionId: optimisticHubId },
      { runnerId: runner.id, hubSessionId: 'hub-authoritative-99' },
    );
    expect(getCachedRemoteSessionEvents(runner.id, 'hub-authoritative-99')?.events[0]?.hub_session_id)
      .toBe('hub-authoritative-99');
    expect(params.sessionsRef.current[0]?.currentTurnId).toBeNull();
  });

  it('scopes launchingKey cleanup so an earlier resumeCandidate does not clear a newer candidate key', async () => {
    const runner = makeRunner();
    const candA = makeCandidate({ providerSessionId: 'prov-A' });
    const candB = makeCandidate({ providerSessionId: 'prov-B' });
    const reqA = deferred<Response>();
    const reqB = deferred<Response>();
    let callCount = 0;
    vi.stubGlobal('fetch', vi.fn(() => {
      callCount += 1;
      return callCount === 1 ? reqA.promise : reqB.promise;
    }));

    let sessions: RemoteSessionInfo[] = [];
    let activeTarget: ActiveRemoteTarget | null = null;
    const params: UseAgentHubActionsParams = {
      runners: [runner],
      sessionsRef: { current: sessions },
      navigationEpochRef: { current: 1 },
      activeSession: null,
      activeRunner: runner,
      canonicalItems: [],
      optimisticPrompts: [],
      setOptimisticPrompts: vi.fn(),
      setSessions: vi.fn((next) => {
        sessions = typeof next === 'function' ? next(sessions) : next;
      }),
      setActiveTarget: vi.fn((next) => {
        activeTarget = typeof next === 'function' ? next(activeTarget) : next;
      }),
      setControlPhase: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: { schedule: vi.fn(), clearAll: vi.fn() } },
      onToastRef: { current: vi.fn() },
    };

    const actions = renderActions(params);
    const pA = actions.resumeCandidate(runner, candA);
    expect(renderActions(params).launchingKey).toBe('prov-A');

    const pB = actions.resumeCandidate(runner, candB);
    expect(renderActions(params).launchingKey).toBe('prov-B');

    reqA.resolve(Response.json({
      receipt: {
        status: 'accepted',
        result: { binding: { hub_session_id: 'hub-A', workspace_path: WORKSPACE_ID, execution_state: 'idle', control_connected: false, current_turn_id: null } },
      },
    }));
    await pA;
    expect(renderActions(params).launchingKey).toBe('prov-B');

    reqB.resolve(Response.json({
      receipt: {
        status: 'accepted',
        result: { binding: { hub_session_id: 'hub-B', workspace_path: WORKSPACE_ID, execution_state: 'idle', control_connected: false, current_turn_id: null } },
      },
    }));
    await pB;
    expect(renderActions(params).launchingKey).toBeNull();
  });
});
