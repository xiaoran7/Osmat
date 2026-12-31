/**
 * Behavioral regression tests for the Remote v3 queued-retry post-remove FIFO TOCTOU guard
 * (`remote-queued-retry-fifo-toctou.test.ts`).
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
    useId: () => (harnessBox.current ? `:fifo${harnessBox.current.cursor++}:` : actual.useId()),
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
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { evaluateQueuedRetryGuard } from '../src/lib/remoteQueuedRetryGuard';
import type { OptimisticRemoteAttachment } from '../src/state/agentHubFsm';
import type { RemoteQueueEntry } from '../src/state/useRemotePromptQueue';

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
    hubSessionId: 'hub-fifo-1',
    hostGeneration: 'gen-1',
    title: 'FIFO Guard Session',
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

const sampleAttachment: OptimisticRemoteAttachment = {
  name: 'migration.png',
  media_type: 'image/png',
  encoding: 'base64',
  data: 'aGVsbG8=',
};

const makeFailedHead = (text = 'Run DB migration', id = 'q-a'): RemoteQueueEntry => ({
  id,
  state: 'failed',
  error: 'runner_rejected',
  command: {
    text,
    attachments: [sampleAttachment],
  },
});

const makeQueuedFollower = (text = 'Run integration tests', id = 'q-b'): RemoteQueueEntry => ({
  id,
  state: 'queued',
  command: { text },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('evaluateQueuedRetryGuard FIFO remaining-items guard', () => {
  const base = {
    prompt: 'Run DB migration',
    isHead: true,
    desktopOccupied: false,
    releasing: false,
    controlPending: false,
    cmdBusy: false,
    canSendGoalNow: false,
    canSteer: false,
    runningSend: 'steer' as const,
    canRetryQueueHeadNow: false,
    canEnqueuePrompt: true,
  };

  it('defaults hasRemainingQueuedItems to false for backward compatibility', () => {
    expect(evaluateQueuedRetryGuard(base)).toEqual({
      goal: false,
      allowSteerNow: false,
      canDirectNow: false,
      blockedByFifo: false,
      blocked: false,
    });
  });

  it('blocks tail re-enqueue via blockedByFifo when !canDirectNow and hasRemainingQueuedItems is true', () => {
    expect(evaluateQueuedRetryGuard({ ...base, hasRemainingQueuedItems: true })).toEqual({
      goal: false,
      allowSteerNow: false,
      canDirectNow: false,
      blockedByFifo: true,
      blocked: true,
    });
  });

  it('allows solo-item fallback when !canDirectNow and hasRemainingQueuedItems is false', () => {
    expect(evaluateQueuedRetryGuard({ ...base, hasRemainingQueuedItems: false })).toEqual({
      goal: false,
      allowSteerNow: false,
      canDirectNow: false,
      blockedByFifo: false,
      blocked: false,
    });
  });

  it('does not set blockedByFifo when direct dispatch is allowed via /goal or steer', () => {
    expect(evaluateQueuedRetryGuard({
      ...base,
      canSteer: true,
      hasRemainingQueuedItems: true,
    })).toEqual({
      goal: false,
      allowSteerNow: true,
      canDirectNow: true,
      blockedByFifo: false,
      blocked: false,
    });

    expect(evaluateQueuedRetryGuard({
      ...base,
      prompt: '/goal Ship hotfix',
      canSendGoalNow: true,
      hasRemainingQueuedItems: true,
    })).toEqual({
      goal: true,
      allowSteerNow: false,
      canDirectNow: true,
      blockedByFifo: false,
      blocked: false,
    });
  });
});

describe('AgentHubComposerDock post-remove FIFO TOCTOU guard', () => {
  function setupDock(initialItems: RemoteQueueEntry[], initialOverrides: Partial<AgentHubComposerDockProps> = {}) {
    stubBrowserEnv();
    const h = createHarness();
    const removeDeferred = createDeferred<boolean>();
    let remoteQueue = [...initialItems];
    const enqueue = vi.fn(async (payload: { prompt: string; attachments?: OptimisticRemoteAttachment[] }) => {
      remoteQueue.push({
        id: `q-enqueued-${remoteQueue.length + 1}`,
        state: 'queued',
        command: { text: payload.prompt, attachments: payload.attachments },
      });
      return true;
    });
    const remove = vi.fn((id: string) => {
      remoteQueue = remoteQueue.filter((item) => item.id !== id);
      return removeDeferred.promise;
    });
    const setAttachments = vi.fn();
    const onDispatchPayload = vi.fn(async () => true as const);
    const pushToast = vi.fn();

    const makeQueue = (items: RemoteQueueEntry[]) => ({
      items,
      busy: false,
      attachments: [],
      enqueue,
      remove,
      steer: vi.fn(async () => true),
      setAttachments,
      migrateAttachments: vi.fn(),
    });

    const baseProps: AgentHubComposerDockProps = {
      queue: makeQueue(initialItems),
      startingTurn: false,
      controlPhase: 'controlled',
      pushToast,
      sendSessionCommand: vi.fn(async () => true),
      session: makeSession(),
      sessionScopeKey: 'scope:runner-1:hub-fifo-1',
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

    const renderWith = (overrides: Partial<AgentHubComposerDockProps> = {}, items?: RemoteQueueEntry[]) => {
      const nextProps: AgentHubComposerDockProps = {
        ...baseProps,
        ...overrides,
        ...(items ? { queue: makeQueue(items) } : {}),
      };
      const el = runHarness(h, () => DockFn(nextProps));
      const composer = findElementByType(el, AgentHubComposer);
      if (!composer) throw new Error('AgentHubComposer not found');
      return composer.props as unknown as AgentHubComposerProps;
    };

    return {
      h,
      removeDeferred,
      enqueue,
      remove,
      setAttachments,
      onDispatchPayload,
      pushToast,
      renderWith,
      getRemoteQueue: () => remoteQueue,
    };
  }

  it('Scenario A: [A(failed), B(queued)] idle->running mid-remove blocks enqueue, restores A + attachments, shows FIFO toast, 0/20 inversions', async () => {
    const fifoToast = 'Wait for the current turn to finish before retrying so queued order is preserved.';
    let inversions = 0;
    let restoredCount = 0;

    for (let i = 0; i < 20; i += 1) {
      const headA = makeFailedHead('Run DB migration', `q-a-${i}`);
      const itemB = makeQueuedFollower('Run integration tests', `q-b-${i}`);
      const ctx = setupDock([headA, itemB]);
      try {
        const initial = ctx.renderWith();
        const retryPromise = Promise.resolve(initial.onRetryQueued());
        expect(ctx.remove).toHaveBeenCalledWith(headA.id);

        // Alternate between parent already updated to [B] and stale pre-rerender [A, B]
        const nextItems = i % 2 === 0 ? [itemB] : [headA, itemB];
        const runningTransition: Partial<AgentHubComposerDockProps> = {
          isRemoteRunning: true,
          canDeliverNow: false,
          canRetryQueueHeadNow: false,
          canSteer: false,
          canEnqueuePrompt: true,
        };
        ctx.renderWith(runningTransition, nextItems);
        ctx.removeDeferred.resolve(true);
        await retryPromise;

        const after = ctx.renderWith(runningTransition, [itemB]);
        const queueTexts = ctx.getRemoteQueue().map((item) => item.command.text);
        if (queueTexts.length === 2 && queueTexts[0] === 'Run integration tests' && queueTexts[1] === 'Run DB migration') {
          inversions += 1;
        }
        expect(ctx.onDispatchPayload).not.toHaveBeenCalled();
        expect(ctx.enqueue).not.toHaveBeenCalled();
        expect(queueTexts).toEqual(['Run integration tests']);
        expect(after.promptDraft).toContain('Run DB migration');
        expect(ctx.setAttachments).toHaveBeenCalledTimes(1);
        const updater = ctx.setAttachments.mock.calls[0][0] as (files: OptimisticRemoteAttachment[]) => OptimisticRemoteAttachment[];
        expect(updater([])).toEqual([sampleAttachment]);
        expect(ctx.pushToast).toHaveBeenCalledWith(fifoToast);
        restoredCount += 1;
      } finally {
        unmountHarness(ctx.h);
      }
    }

    expect(inversions).toBe(0);
    expect(restoredCount).toBe(20);
  });

  it('Scenario B: [A(failed)] + concurrent B arrival + idle->running mid-remove blocks enqueue and restores A + attachments (0/20 inversions)', async () => {
    const fifoToast = 'Wait for the current turn to finish before retrying so queued order is preserved.';
    let inversions = 0;

    for (let i = 0; i < 20; i += 1) {
      const headA = makeFailedHead('Run DB migration', `q-a-${i}`);
      const itemB = makeQueuedFollower('Run integration tests', `q-b-${i}`);
      const ctx = setupDock([headA]);
      try {
        const initial = ctx.renderWith();
        const retryPromise = Promise.resolve(initial.onRetryQueued());
        expect(ctx.remove).toHaveBeenCalledWith(headA.id);

        // Concurrent client enqueues B and starts a turn during queue.remove(A.id)
        const runningTransition: Partial<AgentHubComposerDockProps> = {
          isRemoteRunning: true,
          canDeliverNow: false,
          canRetryQueueHeadNow: false,
          canSteer: false,
          canEnqueuePrompt: true,
        };
        ctx.renderWith(runningTransition, [itemB]);
        ctx.removeDeferred.resolve(true);
        await retryPromise;

        const after = ctx.renderWith(runningTransition, [itemB]);
        if (ctx.enqueue.mock.calls.length > 0) inversions += 1;
        expect(ctx.onDispatchPayload).not.toHaveBeenCalled();
        expect(ctx.enqueue).not.toHaveBeenCalled();
        expect(after.promptDraft).toContain('Run DB migration');
        expect(ctx.setAttachments).toHaveBeenCalledTimes(1);
        const updater = ctx.setAttachments.mock.calls[0][0] as (files: OptimisticRemoteAttachment[]) => OptimisticRemoteAttachment[];
        expect(updater([])).toEqual([sampleAttachment]);
        expect(ctx.pushToast).toHaveBeenCalledWith(fifoToast);
      } finally {
        unmountHarness(ctx.h);
      }
    }

    expect(inversions).toBe(0);
  });

  it('Scenario C (control): solo [A(failed)] idle->running mid-remove still safely re-enqueues [A]', async () => {
    for (let i = 0; i < 20; i += 1) {
      const headA = makeFailedHead('Run DB migration', `q-solo-${i}`);
      const ctx = setupDock([headA]);
      try {
        const initial = ctx.renderWith();
        const retryPromise = Promise.resolve(initial.onRetryQueued());

        // Alternate between stale [A] and already-emptied [] when no other item exists
        const nextItems = i % 2 === 0 ? [] : [headA];
        ctx.renderWith({
          isRemoteRunning: true,
          canDeliverNow: false,
          canRetryQueueHeadNow: false,
          canSteer: false,
          canEnqueuePrompt: true,
        }, nextItems);
        ctx.removeDeferred.resolve(true);
        await retryPromise;

        expect(ctx.onDispatchPayload).not.toHaveBeenCalled();
        expect(ctx.enqueue).toHaveBeenCalledTimes(1);
        expect(ctx.enqueue).toHaveBeenCalledWith({
          prompt: 'Run DB migration',
          attachments: [sampleAttachment],
        });
        expect(ctx.getRemoteQueue().map((item) => item.command.text)).toEqual(['Run DB migration']);
      } finally {
        unmountHarness(ctx.h);
      }
    }
  });

  it('Scenario D: /goal and steer-eligible mid-remove direct dispatch remain unaffected with B queued', async () => {
    // 1. /goal command with B queued
    const goalHead = makeFailedHead('/goal Ship hotfix', 'q-goal-a');
    const followerB = makeQueuedFollower('Follow up task', 'q-goal-b');
    const goalCtx = setupDock([goalHead, followerB], { canSendGoalNow: true });
    try {
      const initial = goalCtx.renderWith();
      const retryPromise = Promise.resolve(initial.onRetryQueued());

      goalCtx.renderWith({
        isRemoteRunning: true,
        canDeliverNow: false,
        canRetryQueueHeadNow: false,
        canSendGoalNow: true,
        canSteer: false,
        canEnqueuePrompt: true,
      }, [followerB]);
      goalCtx.removeDeferred.resolve(true);
      await retryPromise;

      expect(goalCtx.enqueue).not.toHaveBeenCalled();
      expect(goalCtx.onDispatchPayload).toHaveBeenCalledTimes(1);
      expect(goalCtx.onDispatchPayload).toHaveBeenCalledWith(
        { prompt: '/goal Ship hotfix', attachments: [sampleAttachment] },
        false,
      );
    } finally {
      unmountHarness(goalCtx.h);
    }

    // 2. Steer-eligible head with B queued
    const steerHead = makeFailedHead('Steer this turn', 'q-steer-a');
    const steerFollower = makeQueuedFollower('Wait behind', 'q-steer-b');
    const steerCtx = setupDock([steerHead, steerFollower]);
    try {
      const initial = steerCtx.renderWith();
      const retryPromise = Promise.resolve(initial.onRetryQueued());

      steerCtx.renderWith({
        isRemoteRunning: true,
        canDeliverNow: false,
        canRetryQueueHeadNow: false,
        canSteer: true,
        runningSend: 'steer',
        canEnqueuePrompt: true,
      }, [steerFollower]);
      steerCtx.removeDeferred.resolve(true);
      await retryPromise;

      expect(steerCtx.enqueue).not.toHaveBeenCalled();
      expect(steerCtx.onDispatchPayload).toHaveBeenCalledTimes(1);
      expect(steerCtx.onDispatchPayload).toHaveBeenCalledWith(
        { prompt: 'Steer this turn', attachments: [sampleAttachment] },
        true,
      );
    } finally {
      unmountHarness(steerCtx.h);
    }
  });
});
