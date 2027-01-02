/**
 * Behavioral regression tests for Codex handoff guards on queue retry, remote queue enqueue,
 * and interrupted-turn Continue / direct dispatch (`codex-queue-continue-guards.test.ts`).
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const depsChanged = (a?: unknown[], b?: unknown[]) =>
  !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => (harnessBox.current ? `:cg${harnessBox.current.cursor++}:` : actual.useId()),
    useSyncExternalStore: <T,>(s: (cb: () => void) => () => void, snap: () => T, ss?: () => T) =>
      (harnessBox.current ? (harnessBox.current.cursor++, snap()) : actual.useSyncExternalStore(s, snap, ss)),
    useContext<T>(ctx: React.Context<T>) {
      if (harnessBox.current) {
        harnessBox.current.cursor++;
        return (ctx as unknown as { _currentValue: T })._currentValue;
      }
      return actual.useContext(ctx);
    },
    useRef<T>(initial: T) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(initial);
      const i = h.cursor++;
      return (h.refs[i] ??= { current: initial }) as { current: T };
    },
    useState<T>(initial: T | (() => T)) {
      const h = harnessBox.current;
      if (!h) return actual.useState(initial);
      const i = h.cursor++;
      if (!(i in h.states)) h.states[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const set = (next: T | ((p: T) => T)) => {
        h.states[i] = typeof next === 'function' ? (next as (p: T) => T)(h.states[i] as T) : next;
      };
      return [h.states[i] as T, set] as const;
    },
    useMemo<T>(fn: () => T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const i = h.cursor++;
      const prev = h.memos[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = fn();
        h.memos[i] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const i = h.cursor++;
      const prev = h.memos[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[i] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
  };
});

import { AgentHubComposer, type AgentHubComposerProps } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import { AgentHubControlStrip } from '../src/components/AgentHubControlStrip';
import { AgentHubMainStage, type AgentHubMainStageProps } from '../src/components/AgentHubMainStage';
import { AgentHubTurnList } from '../src/components/AgentHubTurnList';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { evaluateQueuedRetryGuard } from '../src/lib/remoteQueuedRetryGuard';
import type { OptimisticRemoteAttachment } from '../src/state/agentHubFsm';
import { useActiveRemoteControl } from '../src/state/activeRemoteControlBridge';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { useRemotePromptQueue, type RemoteQueueEntry } from '../src/state/useRemotePromptQueue';

const createHarness = (): HookHarness => ({
  cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [],
});

const runHarness = <T,>(h: HookHarness, render: () => T): T => {
  harnessBox.current = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    const out = render();
    for (const eff of h.pendingEffects.splice(0)) {
      const prev = h.effects[eff.index];
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        const cleanup = eff.create();
        h.effects[eff.index] = { deps: eff.deps, cleanup };
      }
    }
    return out;
  } finally {
    harnessBox.current = null;
  }
};

const unmountHarness = (h: HookHarness) => {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
};

type AnyEl = ReactElement<Record<string, unknown>>;

function findElementByType(node: ReactNode, targetType: unknown): AnyEl | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementByType(child, targetType);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as AnyEl;
  if (el.type === targetType) return el;
  return findElementByType(el.props.children as ReactNode, targetType);
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stubBrowserEnv() {
  const store = new Map<string, string>();
  const storage = {
    get length() { return store.size; },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('document', {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal('window', {
    location: new URL('http://localhost/'),
    localStorage: storage,
    sessionStorage: storage,
    setInterval: vi.fn(() => 1),
    clearInterval: vi.fn(),
    requestAnimationFrame: vi.fn(() => 1),
    cancelAnimationFrame: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-codex-1',
    hostGeneration: 'gen-1',
    title: 'Codex Session',
    agent: 'codex',
    workspacePath: '/work/demo',
    providerSessionId: '01234567-1234-4321-9123-123456789abc',
    online: true,
    executionState: 'idle',
    controlConnected: true,
    currentTurnId: null,
    desktopActive: false,
    ...overrides,
  };
}

const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;
const MainStageFn = (AgentHubMainStage as unknown as { type: (p: AgentHubMainStageProps) => ReactElement }).type;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('evaluateQueuedRetryGuard pure helper', () => {
  const base = {
    prompt: 'Retry this message',
    isHead: true,
    desktopOccupied: false,
    releasing: false,
    controlPending: false,
    cmdBusy: false,
    canSendGoalNow: false,
    canSteer: false,
    runningSend: 'steer' as const,
    canRetryQueueHeadNow: true,
    canEnqueuePrompt: true,
  };

  it('allows direct head retry when idle and unblocked', () => {
    expect(evaluateQueuedRetryGuard(base)).toEqual({
      goal: false,
      allowSteerNow: false,
      canDirectNow: true,
      blockedByFifo: false,
      blocked: false,
    });
  });

  it('computes steer and goal intent correctly', () => {
    expect(evaluateQueuedRetryGuard({ ...base, canRetryQueueHeadNow: false, canSteer: true })).toEqual({
      goal: false,
      allowSteerNow: true,
      canDirectNow: true,
      blockedByFifo: false,
      blocked: false,
    });
    expect(evaluateQueuedRetryGuard({
      ...base,
      prompt: '/goal Ship the fix',
      canSendGoalNow: true,
      canRetryQueueHeadNow: false,
      isHead: false,
    })).toEqual({
      goal: true,
      allowSteerNow: false,
      canDirectNow: true,
      blockedByFifo: false,
      blocked: false,
    });
  });

  it('blocks on desktopOccupied, releasing, controlPending, cmdBusy, or missing direct+enqueue eligibility', () => {
    expect(evaluateQueuedRetryGuard({ ...base, desktopOccupied: true }).blocked).toBe(true);
    expect(evaluateQueuedRetryGuard({ ...base, releasing: true }).blocked).toBe(true);
    expect(evaluateQueuedRetryGuard({ ...base, controlPending: true }).blocked).toBe(true);
    expect(evaluateQueuedRetryGuard({ ...base, cmdBusy: true }).blocked).toBe(true);
    expect(evaluateQueuedRetryGuard({
      ...base,
      canRetryQueueHeadNow: false,
      canEnqueuePrompt: false,
    }).blocked).toBe(true);
  });
});

describe('AgentHubComposerDock handleRetryQueued live handoff guards (10 TOCTOU cases + happy paths)', () => {
  const sampleAttachment: OptimisticRemoteAttachment = {
    name: 'trace.png',
    media_type: 'image/png',
    encoding: 'base64',
    data: 'aGVsbG8=',
  };

  const makeFailedItem = (id = 'q-1'): RemoteQueueEntry => ({
    id,
    state: 'failed',
    error: 'runner_rejected',
    command: {
      text: 'Apply patch and run tests',
      attachments: [sampleAttachment],
    },
  });

  function setupDock(initialOverrides: Partial<AgentHubComposerDockProps> = {}) {
    stubBrowserEnv();
    const h = createHarness();
    const removeDeferred = createDeferred<boolean>();
    const enqueue = vi.fn(async () => true);
    const remove = vi.fn(() => removeDeferred.promise);
    const setAttachments = vi.fn();
    const onDispatchPayload = vi.fn(async () => true as const);
    const pushToast = vi.fn();
    const baseProps: AgentHubComposerDockProps = {
      queue: {
        items: [makeFailedItem()],
        busy: false,
        attachments: [],
        enqueue,
        remove,
        steer: vi.fn(async () => true),
        setAttachments,
        migrateAttachments: vi.fn(),
      },
      startingTurn: false,
      controlPhase: 'controlled',
      pushToast,
      sendSessionCommand: vi.fn(async () => true),
      session: makeSession(),
      sessionScopeKey: 'scope:runner-1:hub-codex-1',
      runnerLabel: 'Desktop',
      modelOptions: [],
      codexGoal: false,
      canSendGoalNow: false,
      isMobile: false,
      isEn: true,
      isRemoteRunning: false,
      cmdBusy: false,
      controlPending: false,
      browserOnline: true,
      desktopOccupied: false,
      canDeliverNow: true,
      canRetryQueueHeadNow: true,
      retryBlockedReason: '',
      canEnqueuePrompt: true,
      writeBlockedReason: '',
      canSteer: false,
      runningSend: 'steer',
      syncDrafts: false,
      onDispatchPayload,
      ...initialOverrides,
    };

    const renderWith = (overrides: Partial<AgentHubComposerDockProps> = {}) => {
      const el = runHarness(h, () => DockFn({ ...baseProps, ...overrides }));
      const composer = findElementByType(el, AgentHubComposer);
      if (!composer) throw new Error('AgentHubComposer not found');
      return composer.props as unknown as AgentHubComposerProps;
    };

    return { h, removeDeferred, enqueue, remove, setAttachments, onDispatchPayload, pushToast, renderWith };
  }

  const blockedTransitions: Array<{
    name: string;
    next: Partial<AgentHubComposerDockProps>;
    expectedReason: string;
  }> = [
    {
      name: '1. desktopOccupied becomes true during queue.remove',
      next: {
        desktopOccupied: true,
        canDeliverNow: false,
        canRetryQueueHeadNow: false,
        canEnqueuePrompt: false,
        writeBlockedReason: 'Active in Codex Desktop.',
      },
      expectedReason: 'Active in Codex Desktop.',
    },
    {
      name: '2. session.executionState enters releasing_control during queue.remove',
      next: {
        session: makeSession({ executionState: 'releasing_control' }),
        writeBlockedReason: 'Releasing session control.',
      },
      expectedReason: 'Releasing session control.',
    },
    {
      name: '3. controlPhase enters releasing during queue.remove',
      next: {
        controlPhase: 'releasing',
        writeBlockedReason: 'Releasing session control.',
      },
      expectedReason: 'Releasing session control.',
    },
    {
      name: '4. controlPending becomes true during queue.remove',
      next: {
        controlPending: true,
        writeBlockedReason: 'Wait for session control to finish.',
      },
      expectedReason: 'Wait for session control to finish.',
    },
    {
      name: '5. cmdBusy becomes true during queue.remove',
      next: {
        cmdBusy: true,
        retryBlockedReason: 'Another command is in flight.',
      },
      expectedReason: 'Another command is in flight.',
    },
    {
      name: '6. browser goes offline and enqueue disabled during queue.remove',
      next: {
        browserOnline: false,
        canDeliverNow: false,
        canRetryQueueHeadNow: false,
        canEnqueuePrompt: false,
      },
      expectedReason: 'Browser is offline. Reconnect before retrying.',
    },
    {
      name: '7. session becomes running with steer & enqueue disabled during queue.remove',
      next: {
        isRemoteRunning: true,
        canDeliverNow: false,
        canRetryQueueHeadNow: false,
        canSteer: false,
        canEnqueuePrompt: false,
      },
      expectedReason: 'Wait for the current turn to finish before retrying so queued order is preserved.',
    },
    {
      name: '8. combined desktopOccupied + controlPending during queue.remove',
      next: {
        desktopOccupied: true,
        controlPending: true,
        writeBlockedReason: 'Desktop took over.',
      },
      expectedReason: 'Desktop took over.',
    },
    {
      name: '9. releasing_control blocks even if stale canEnqueuePrompt stays true',
      next: {
        session: makeSession({ executionState: 'releasing_control' }),
        canEnqueuePrompt: true,
        writeBlockedReason: 'Releasing control.',
      },
      expectedReason: 'Releasing control.',
    },
  ];

  it.each(blockedTransitions)('blocks post-await dispatch and restores draft + attachments: $name', async ({ next, expectedReason }) => {
    const ctx = setupDock();
    try {
      const initialComposer = ctx.renderWith();
      const retryPromise = Promise.resolve(initialComposer.onRetryQueued());
      expect(ctx.remove).toHaveBeenCalledWith('q-1');

      // State transitions while queue.remove is in flight
      ctx.renderWith(next);
      ctx.removeDeferred.resolve(true);
      await retryPromise;

      // Re-render to inspect restored draft state
      const afterComposer = ctx.renderWith(next);
      expect(ctx.onDispatchPayload).not.toHaveBeenCalled();
      expect(ctx.enqueue).not.toHaveBeenCalled();
      expect(afterComposer.promptDraft).toContain('Apply patch and run tests');
      expect(ctx.setAttachments).toHaveBeenCalledTimes(1);
      const updater = ctx.setAttachments.mock.calls[0][0] as (files: OptimisticRemoteAttachment[]) => OptimisticRemoteAttachment[];
      expect(updater([])).toEqual([sampleAttachment]);
      expect(ctx.pushToast).toHaveBeenCalledWith(expectedReason);
    } finally {
      unmountHarness(ctx.h);
    }
  });

  it('10. routes idle->running mid-retry transition to queue.enqueue instead of unguarded direct dispatch', async () => {
    const ctx = setupDock();
    try {
      const initialComposer = ctx.renderWith();
      const retryPromise = Promise.resolve(initialComposer.onRetryQueued());

      // Mid-retry transition: turn started running, direct retry no longer allowed, enqueue still allowed
      ctx.renderWith({
        isRemoteRunning: true,
        canDeliverNow: false,
        canRetryQueueHeadNow: false,
        canSteer: false,
        canEnqueuePrompt: true,
        cmdBusy: false,
      });
      ctx.removeDeferred.resolve(true);
      await retryPromise;

      expect(ctx.onDispatchPayload).not.toHaveBeenCalled();
      expect(ctx.enqueue).toHaveBeenCalledTimes(1);
      expect(ctx.enqueue).toHaveBeenCalledWith({
        prompt: 'Apply patch and run tests',
        attachments: [sampleAttachment],
      });
    } finally {
      unmountHarness(ctx.h);
    }
  });

  it('allows idle retry and uses live onDispatchPayload and live steer mode', async () => {
    const ctx = setupDock();
    try {
      const freshDispatch = vi.fn(async () => true as const);
      const initialComposer = ctx.renderWith();
      const retryPromise = Promise.resolve(initialComposer.onRetryQueued());

      ctx.renderWith({
        canRetryQueueHeadNow: false,
        canSteer: true,
        runningSend: 'steer',
        onDispatchPayload: freshDispatch,
      });
      ctx.removeDeferred.resolve(true);
      await retryPromise;

      expect(ctx.onDispatchPayload).not.toHaveBeenCalled();
      expect(freshDispatch).toHaveBeenCalledTimes(1);
      expect(freshDispatch).toHaveBeenCalledWith(
        { prompt: 'Apply patch and run tests', attachments: [sampleAttachment] },
        true,
      );
    } finally {
      unmountHarness(ctx.h);
    }
  });
});

describe('useRemotePromptQueue.enqueue fail-fast release and occupancy guard', () => {
  it('returns false without hitting network when active session is releasing_control or Codex desktop-active', async () => {
    stubBrowserEnv();
    const fetchMock = vi.fn(async () => Response.json({ revision: 'r1', items: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    try {
      const initial = runHarness(h, () =>
        useRemotePromptQueue('ep-1', true, makeSession(), [], vi.fn(), true),
      );
      fetchMock.mockClear();

      // Transition to releasing_control and call stale enqueue closure
      runHarness(h, () =>
        useRemotePromptQueue('ep-1', true, makeSession({ executionState: 'releasing_control' }), [], vi.fn(), true),
      );
      await expect(initial.enqueue({ prompt: 'blocked releasing' })).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();

      // Transition to Codex desktop-active without control
      runHarness(h, () =>
        useRemotePromptQueue(
          'ep-1',
          true,
          makeSession({ agent: 'codex', controlConnected: false, desktopActive: true }),
          [],
          vi.fn(),
          true,
        ),
      );
      await expect(initial.enqueue({ prompt: 'blocked desktop' })).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();

      // Transition back to controlled idle Codex session -> enqueue proceeds
      runHarness(h, () =>
        useRemotePromptQueue(
          'ep-1',
          true,
          makeSession({ agent: 'codex', controlConnected: true, desktopActive: false }),
          [],
          vi.fn(),
          true,
        ),
      );
      fetchMock.mockClear();
      await expect(initial.enqueue({ prompt: 'allowed prompt' })).resolves.toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      unmountHarness(h);
    }
  });
});

describe('AgentHubMainStage handleContinueStep & dispatchPayload guards (9 blocked states + double-click + controlPending)', () => {
  function setupMainStage(
    sessionOverrides: Partial<RemoteSessionInfo> = {},
    hubOverrides: Partial<AgentHubGlobalStore> = {},
  ) {
    stubBrowserEnv();
    const h = createHarness();
    const sendOptimisticPrompt = vi.fn(async () => true);
    const makeHub = (overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore => ({
      configured: true,
      browserOnline: true,
      streamState: 'connected',
      controlPhase: 'controlled',
      cmdBusy: false,
      loadingHistory: false,
      hasPendingOptimisticPrompt: false,
      activeRunner: { id: 'runner-1', deviceName: 'demo-pc', online: true, hostGeneration: 'gen-1', candidates: [] },
      activeItems: [
        { id: 'u1', kind: 'user', text: 'Do work' },
        { id: 'a1', kind: 'assistant', text: 'Interrupted' },
      ],
      activePlanSteps: [],
      activePendingApprovals: [],
      activePendingQuestions: [],
      queue: {
        items: [],
        busy: false,
        attachments: [],
        enqueue: vi.fn(async () => true),
        remove: vi.fn(async () => true),
        steer: vi.fn(async () => true),
        setAttachments: vi.fn(),
        migrateAttachments: vi.fn(),
      },
      resolvingIds: new Set<string>(),
      pendingCountForSession: () => 0,
      runners: [{ id: 'runner-1', deviceName: 'demo-pc', online: true, hostGeneration: 'gen-1', candidates: [] }],
      sessions: [],
      refreshActiveHistory: vi.fn(async () => {}),
      refreshSnapshot: vi.fn(async () => {}),
      sendOptimisticPrompt,
      sendSessionCommand: vi.fn(async () => true),
      resolveApproval: vi.fn(async () => true),
      answerQuestion: vi.fn(async () => true),
      retryOptimisticPrompt: vi.fn(async () => true),
      dismissOptimisticPrompt: vi.fn(),
      ...hubOverrides,
      ...overrides,
    } as unknown as AgentHubGlobalStore);

    const renderStage = (
      sOverrides: Partial<RemoteSessionInfo> = {},
      hOverrides: Partial<AgentHubGlobalStore> = {},
    ) => {
      const tree = runHarness(h, () =>
        MainStageFn({
          agentHub: makeHub(hOverrides),
          session: makeSession({ ...sessionOverrides, ...sOverrides }),
          isMobile: false,
        }),
      );
      const turnList = findElementByType(tree, AgentHubTurnList);
      const dock = findElementByType(tree, AgentHubComposerDock);
      const strip = findElementByType(tree, AgentHubControlStrip);
      if (!turnList || !dock) throw new Error('Expected AgentHubTurnList and AgentHubComposerDock');
      return {
        onContinueStep: turnList.props.onContinueStep as () => void,
        onDispatchPayload: dock.props.onDispatchPayload as AgentHubComposerDockProps['onDispatchPayload'],
        control: strip?.props.control as { start: (mode: 'acquire' | 'release') => Promise<void>; pending: boolean } | undefined,
      };
    };

    return { h, sendOptimisticPrompt, renderStage };
  }

  const blockedContinueCases: Array<{
    name: string;
    session?: Partial<RemoteSessionInfo>;
    hub?: Partial<AgentHubGlobalStore>;
  }> = [
    { name: '1. desktopOccupied', session: { controlConnected: false, desktopActive: true } },
    { name: '2. releasing_control', session: { executionState: 'releasing_control' } },
    { name: '3. running turn', session: { executionState: 'running' } },
    {
      name: '4. waiting on approval',
      hub: {
        activePendingApprovals: [{ id: 'ap-1', hubSessionId: 'hub-codex-1', method: 'exec', params: {} }] as unknown as AgentHubGlobalStore['activePendingApprovals'],
      },
    },
    {
      name: '5. queued items present',
      hub: {
        queue: {
          items: [{ id: 'q1', state: 'waiting', command: { text: 'queued' } }],
          busy: false,
          attachments: [],
          enqueue: vi.fn(async () => true),
          remove: vi.fn(async () => true),
          steer: vi.fn(async () => true),
          setAttachments: vi.fn(),
          migrateAttachments: vi.fn(),
        },
      },
    },
    { name: '6. hasPendingOptimisticPrompt', hub: { hasPendingOptimisticPrompt: true } },
    { name: '7. browser offline', hub: { browserOnline: false } },
    { name: '8. session offline', session: { online: false } },
    { name: '9. cmdBusy', hub: { cmdBusy: true } },
  ];

  it.each(blockedContinueCases)('blocks stale handleContinueStep when $name', async ({ session, hub }) => {
    const ctx = setupMainStage();
    try {
      // Capture handleContinueStep while idle
      const { onContinueStep } = ctx.renderStage();
      // Transition into blocked state before click fires
      ctx.renderStage(session, hub);
      onContinueStep();
      await Promise.resolve();
      expect(ctx.sendOptimisticPrompt).not.toHaveBeenCalled();
    } finally {
      unmountHarness(ctx.h);
    }
  });

  it('blocks dispatchPayload and handleContinueStep while control.pending is true', async () => {
    const takeoverDeferred = createDeferred<string | null>();
    const idleCandidate = {
      provider: 'codex',
      providerSessionId: '01234567-1234-4321-9123-123456789abc',
      executionState: 'idle',
      desktopActive: false,
      workspacePath: '/work/demo',
      title: 'Codex Session',
    };
    const runnerWithCandidate = {
      id: 'runner-1',
      deviceName: 'demo-pc',
      online: true,
      hostGeneration: 'gen-1',
      candidates: [idleCandidate],
    };
    const ctx = setupMainStage(
      { controlConnected: false, desktopActive: false },
      {
        activeRunner: runnerWithCandidate as unknown as AgentHubGlobalStore['activeRunner'],
        runners: [runnerWithCandidate as unknown as NonNullable<AgentHubGlobalStore['runners']>[number]],
        changeSessionControl: vi.fn(() => takeoverDeferred.promise),
      },
    );
    try {
      const readBridge = () => {
        const bh = createHarness();
        const state = runHarness(bh, () => useActiveRemoteControl());
        unmountHarness(bh);
        return state;
      };
      ctx.renderStage();
      const bridge = readBridge();
      expect(bridge?.onAcquire).toBeTypeOf('function');
      // Start acquiring control so control.pending becomes true
      bridge!.onAcquire();
      const pendingRender = ctx.renderStage();
      expect(pendingRender.control?.pending).toBe(true);

      const dispatched = await pendingRender.onDispatchPayload({ prompt: 'should block' });
      expect(dispatched).toBe(false);
      pendingRender.onContinueStep();
      await Promise.resolve();
      expect(ctx.sendOptimisticPrompt).not.toHaveBeenCalled();
    } finally {
      takeoverDeferred.resolve(null);
      unmountHarness(ctx.h);
    }
  });

  it('blocks rapid double-clicks on handleContinueStep and recovers after resolve or reject', async () => {
    const firstCall = createDeferred<boolean>();
    const secondCall = createDeferred<boolean>();
    const sendOptimisticPrompt = vi.fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => firstCall.promise)
      .mockImplementationOnce(() => secondCall.promise)
      .mockResolvedValueOnce(true);

    const ctx = setupMainStage({}, { sendOptimisticPrompt });
    try {
      const { onContinueStep } = ctx.renderStage();
      // Rapid double-click while first dispatch is in flight
      onContinueStep();
      onContinueStep();
      expect(sendOptimisticPrompt).toHaveBeenCalledTimes(1);

      // Resolve first -> lock releases
      firstCall.resolve(true);
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Next click starts second dispatch, which rejects -> lock still clears in finally
      onContinueStep();
      expect(sendOptimisticPrompt).toHaveBeenCalledTimes(2);
      secondCall.reject(new Error('network_blip'));
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Third click succeeds after rejection recovery
      onContinueStep();
      expect(sendOptimisticPrompt).toHaveBeenCalledTimes(3);
    } finally {
      unmountHarness(ctx.h);
    }
  });
});
