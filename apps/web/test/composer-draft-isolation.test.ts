/**
 * Behavioral regression tests for remote composer draft-isolation state and explicit guards.
 * Covers all 4 probe scenarios (N=20 each):
 *   1. New draft typed during in-flight submit + pagehide (no server wipe)
 *   2. pagehide clear during in-flight submit + deterministic rejection + reload (resync via restoreLocal)
 *   3. Indeterminate failure across queue.busy re-renders + 180ms timer / pagehide (no localStorage resurrection)
 *   4. Queued edit during in-flight direct send (sendingQueued disables Edit, handleEditQueued skips remove,
 *      appendLocalDraft replaces suppressed text instead of gluing)
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  subscriptions: Array<{ subscribe: (onStoreChange: () => void) => () => void; unsubscribe?: () => void }>;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const tactileCalls = vi.hoisted(() => [] as string[]);
const remoteDraftMock = vi.hoisted(() => ({
  handler: null as null | ((path: string, body: Record<string, unknown>, keepalive?: boolean) => Promise<unknown>),
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [], subscriptions: [] };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  harnessBox.current = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    return fn();
  } finally {
    harnessBox.current = null;
  }
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  for (const sub of h.subscriptions) {
    sub?.unsubscribe?.();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
  h.subscriptions.length = 0;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessBox.current;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ index: idx, create, deps });
      }
    },
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ): T {
      const h = harnessBox.current;
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      const idx = h.cursor++;
      const prev = h.subscriptions[idx];
      if (!prev || prev.subscribe !== subscribe) {
        prev?.unsubscribe?.();
        h.subscriptions[idx] = { subscribe, unsubscribe: subscribe(() => {}) };
      }
      return getSnapshot();
    },
  };
});

vi.mock('../src/state/productCommandsApi', () => ({ useSlashCommands: () => [] }));
vi.mock('../src/utils/interactionPhysics', () => ({
  triggerTactileFeedback: (kind: string) => { tactileCalls.push(kind); },
}));
vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    requestRemoteV3Json: async (
      path: string,
      body?: Record<string, unknown>,
      _a?: unknown,
      _b?: unknown,
      _signal?: unknown,
      keepalive?: boolean,
    ) => {
      if (!remoteDraftMock.handler) throw new Error('unexpected requestRemoteV3Json');
      return remoteDraftMock.handler(path, body ?? {}, keepalive);
    },
  };
});

import { AgentHubComposer, type AgentHubComposerSubmitPayload } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  clearComposerDraftIsolation,
  clearComposerDraftSuppressionOnEdit,
  computePersistedComposerDraft,
  getComposerDraftIsolationEntry,
  getInFlightSubmittedDraft,
  isComposerSubmitInFlight,
  markComposerDraftIndeterminate,
  resetComposerDraftIsolation,
  shouldFlushSharedDraftClearOnPageHide,
  startComposerSubmitIsolation,
} from '../src/lib/composerDraftIsolation';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import { acquireDirectPromptCmdId, clearAllInFlightCmdJournal } from '../src/lib/remoteInFlightJournal';
import { recordRemoteEnqueueOutcome, remoteQueuePath } from '../src/state/useRemotePromptQueue';
import {
  buildSessionDraftScopeKey,
  resetDraftEndpointCapabilities,
  type SharedDraftSnapshot,
} from '../src/state/useSharedDraft';
import { readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;
const activeHarnesses: HookHarness[] = [];

function installFakeBrowser() {
  const store = new Map<string, string>();
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const storage = {
    get length() { return store.size; },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  const doc = {
    hidden: false,
    addEventListener: (ev: string, fn: () => void) => {
      let set = docListeners.get(ev);
      if (!set) { set = new Set(); docListeners.set(ev, set); }
      set.add(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => { docListeners.get(ev)?.delete(fn); },
  };
  const win = {
    localStorage: storage,
    sessionStorage: storage,
    location: new URL('http://localhost/'),
    addEventListener: (ev: string, fn: () => void) => {
      let set = winListeners.get(ev);
      if (!set) { set = new Set(); winListeners.set(ev, set); }
      set.add(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => { winListeners.get(ev)?.delete(fn); },
    dispatch: (ev: string) => {
      for (const fn of Array.from(winListeners.get(ev) ?? [])) fn();
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  return { store, win, doc };
}

function findElement(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, type);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  if (node.type === type) return node as ReactElement<Record<string, unknown>>;
  const props = node.props as { children?: ReactNode };
  return findElement(props.children, type);
}

function makeSession(id: string): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    hubSessionId: id,
    agent: 'codex',
    workspacePath: '/workspace/osmat',
    title: 'Session',
    online: true,
    controlConnected: true,
    executionState: 'idle',
    hostGeneration: 'gen-1',
  };
}

function makeDockProps(
  session: RemoteSessionInfo,
  overrides: Partial<AgentHubComposerDockProps> = {},
): AgentHubComposerDockProps {
  const scopeKey = buildSessionDraftScopeKey(session);
  return {
    queue: {
      items: [],
      busy: false,
      attachments: [],
      enqueue: vi.fn(async () => true),
      remove: vi.fn(async () => true),
      steer: vi.fn(async () => true),
      setAttachments: vi.fn(),
      migrateAttachments: vi.fn(),
    } as unknown as AgentHubComposerDockProps['queue'],
    startingTurn: false,
    controlPhase: 'controlled',
    sendSessionCommand: vi.fn(async () => true),
    session,
    sessionScopeKey: scopeKey,
    runnerLabel: 'PC',
    modelOptions: [],
    codexGoal: false,
    canSendGoalNow: false,
    isMobile: false,
    isEn: false,
    isRemoteRunning: false,
    cmdBusy: false,
    controlPending: false,
    browserOnline: true,
    canDeliverNow: true,
    canSteer: false,
    syncDrafts: false,
    onDispatchPayload: vi.fn(async () => true),
    ...overrides,
  };
}

function renderDock(h: HookHarness, props: AgentHubComposerDockProps) {
  const tree = renderWithHarness(h, () => DockFn(props));
  flushEffects(h);
  const composer = findElement(tree, AgentHubComposer)!;
  return {
    promptDraft: composer.props.promptDraft as string,
    sendingQueued: composer.props.sendingQueued as boolean,
    setDraft: composer.props.onPromptDraftChange as (next: string) => void,
    submit: composer.props.onSubmitPrompt as (
      payload: AgentHubComposerSubmitPayload,
      shouldQueue?: boolean,
      wasSlash?: boolean,
    ) => Promise<void>,
    editQueued: composer.props.onEditQueued as () => Promise<void>,
  };
}

beforeEach(() => {
  tactileCalls.length = 0;
  remoteDraftMock.handler = null;
  resetComposerDraftIsolation();
  resetDraftEndpointCapabilities();
});

afterEach(() => {
  while (activeHarnesses.length > 0) unmountHarness(activeHarnesses.pop()!);
  remoteDraftMock.handler = null;
  resetComposerDraftIsolation();
  clearAllInFlightCmdJournal();
  resetDraftEndpointCapabilities();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('composerDraftIsolation pure state module', () => {
  it('tracks in_flight lock, edit suppression clearing, indeterminate transition, and tenant cache reset', () => {
    const scope = 'scope-a';
    expect(startComposerSubmitIsolation(scope, 'hello')).toBe(true);
    expect(startComposerSubmitIsolation(scope, 'hello')).toBe(false);
    expect(isComposerSubmitInFlight(scope)).toBe(true);
    expect(getInFlightSubmittedDraft(scope)).toBe('hello');
    expect(computePersistedComposerDraft(scope, 'hello')).toBe('');
    expect(shouldFlushSharedDraftClearOnPageHide(scope, 'hello')).toBe(true);

    // Editing to a new draft clears suppression immediately while keeping the active in_flight lock
    expect(clearComposerDraftSuppressionOnEdit(scope, 'second draft')).toBe(true);
    expect(isComposerSubmitInFlight(scope)).toBe(true);
    expect(shouldFlushSharedDraftClearOnPageHide(scope, 'second draft')).toBe(false);
    expect(shouldFlushSharedDraftClearOnPageHide(scope, 'hello')).toBe(false);
    expect(computePersistedComposerDraft(scope, 'hello')).toBe('hello');

    // Indeterminate outcome after user already edited away deletes entry rather than suppressing
    markComposerDraftIndeterminate(scope);
    expect(getComposerDraftIsolationEntry(scope)).toBeUndefined();

    // Indeterminate outcome without user edit transitions to suppressed_indeterminate
    expect(startComposerSubmitIsolation(scope, 'uncertain')).toBe(true);
    markComposerDraftIndeterminate(scope);
    expect(isComposerSubmitInFlight(scope)).toBe(false);
    expect(getInFlightSubmittedDraft(scope)).toBe('');
    expect(computePersistedComposerDraft(scope, 'uncertain')).toBe('');
    expect(shouldFlushSharedDraftClearOnPageHide(scope, 'uncertain')).toBe(true);

    // Platform tenant cache reset clears all scopes
    clearPlatformTenantCaches();
    expect(getComposerDraftIsolationEntry(scope)).toBeUndefined();
    clearComposerDraftIsolation(scope);
  });
});

describe('AgentHubComposerDock draft isolation behavioral regressions (N=20)', () => {
  it('Scenario 1: preserves new draft on pagehide during in-flight submit without flushing empty to server (N=20)', async () => {
    let wipedCount = 0;
    for (let i = 0; i < 20; i += 1) {
      vi.useFakeTimers();
      resetDraftEndpointCapabilities();
      resetComposerDraftIsolation();
      const { win } = installFakeBrowser();
      const session = makeSession(`s1-${i}`);
      const scope = { endpoint: 'https://gw.example.com', account: 'user:tanner', explicitAccount: true };
      const scopeKey = buildSessionDraftScopeKey(session, scope);
      const firstDraft = `First prompt ${i}`;
      const secondDraft = `Second draft typed in flight ${i}`;
      writeSessionDraft(scopeKey, firstDraft);

      let serverDraft: SharedDraftSnapshot = { revision: 1, text: firstDraft };
      const saveCalls: Array<{ text: string; keepalive?: boolean }> = [];
      remoteDraftMock.handler = async (_p, body, keepalive) => {
        if (body.action === 'draft') return { ...serverDraft };
        saveCalls.push({ text: String(body.text ?? ''), keepalive });
        serverDraft = { revision: serverDraft.revision + 1, text: String(body.text ?? '') };
        return { ...serverDraft };
      };

      const h = createHarness();
      activeHarnesses.push(h);
      const props = makeDockProps(session, {
        sessionScopeKey: scopeKey,
        draftScope: scope,
        syncDrafts: true,
        canDeliverNow: false,
        canEnqueuePrompt: true,
        queue: {
          items: [],
          busy: false,
          attachments: [],
          enqueue: vi.fn(() => new Promise<boolean>(() => {})),
          remove: vi.fn(async () => true),
          steer: vi.fn(async () => true),
          setAttachments: vi.fn(),
          migrateAttachments: vi.fn(),
        } as unknown as AgentHubComposerDockProps['queue'],
      });
      const v1 = renderDock(h, props);
      await vi.advanceTimersByTimeAsync(0);

      void v1.submit({ prompt: firstDraft });
      v1.setDraft(secondDraft);
      renderDock(h, props);
      await vi.advanceTimersByTimeAsync(700);

      // Background tab: pagehide must NOT flush empty string to server
      win.dispatch('pagehide');
      await vi.advanceTimersByTimeAsync(0);

      const flushedEmpty = saveCalls.some((c) => c.text === '');
      if (flushedEmpty || serverDraft.text !== secondDraft || readSessionDraft(scopeKey) !== secondDraft) {
        wipedCount += 1;
      }

      unmountHarness(activeHarnesses.pop()!);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
    expect(wipedCount).toBe(0);
  });

  it('Scenario 2: resyncs useSharedDraft via restoreLocal on deterministic rejection after pagehide clear (N=20)', async () => {
    let wipedOnReload = 0;
    for (let i = 0; i < 20; i += 1) {
      vi.useFakeTimers();
      resetDraftEndpointCapabilities();
      resetComposerDraftIsolation();
      const { win } = installFakeBrowser();
      const session = makeSession(`s2-${i}`);
      const scope = { endpoint: 'https://gw.example.com', account: 'user:tanner', explicitAccount: true };
      const scopeKey = buildSessionDraftScopeKey(session, scope);
      const original = `Must survive rejection ${i}`;
      writeSessionDraft(scopeKey, original);

      let serverDraft: SharedDraftSnapshot = { revision: 1, text: original };
      remoteDraftMock.handler = async (_p, body) => {
        if (body.action === 'draft') return { ...serverDraft };
        serverDraft = { revision: serverDraft.revision + 1, text: String(body.text ?? '') };
        return { ...serverDraft };
      };

      let resolveEnqueue!: (ok: boolean) => void;
      const queuePath = remoteQueuePath(session);
      const h1 = createHarness();
      activeHarnesses.push(h1);
      const props = makeDockProps(session, {
        sessionScopeKey: scopeKey,
        draftScope: scope,
        syncDrafts: true,
        canDeliverNow: false,
        canEnqueuePrompt: true,
        queue: {
          items: [],
          busy: false,
          attachments: [],
          enqueue: vi.fn(() => new Promise<boolean>((resolve) => { resolveEnqueue = resolve; })),
          remove: vi.fn(async () => true),
          steer: vi.fn(async () => true),
          setAttachments: vi.fn(),
          migrateAttachments: vi.fn(),
        } as unknown as AgentHubComposerDockProps['queue'],
      });

      const v1 = renderDock(h1, props);
      await vi.advanceTimersByTimeAsync(0);

      const pending = v1.submit({ prompt: original });
      // User backgrounds tab while submit is in flight -> pagehide clears server draft
      win.dispatch('pagehide');
      await vi.advanceTimersByTimeAsync(0);
      expect(serverDraft.text).toBe('');

      // Server deterministically rejects (e.g. queue_full / HTTP 413)
      recordRemoteEnqueueOutcome(queuePath, 'not_delivered');
      resolveEnqueue(false);
      await pending;
      expect(readSessionDraft(scopeKey)).toBe(original);

      // Simulate immediate reload before debounce finishes (or after) -> restored draft must survive
      unmountHarness(activeHarnesses.pop()!);
      const h2 = createHarness();
      activeHarnesses.push(h2);
      const v2 = renderDock(h2, props);
      await vi.advanceTimersByTimeAsync(0);

      if (v2.promptDraft !== original || serverDraft.text !== original || readSessionDraft(scopeKey) !== original) {
        wipedOnReload += 1;
      }

      unmountHarness(activeHarnesses.pop()!);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
    expect(wipedOnReload).toBe(0);
  });

  it('Scenario 3: does not resurrect indeterminate draft in localStorage across queue.busy re-renders (N=20)', async () => {
    let resurrectedCount = 0;
    for (let i = 0; i < 20; i += 1) {
      vi.useFakeTimers();
      resetComposerDraftIsolation();
      const { win } = installFakeBrowser();
      const session = makeSession(`s3-${i}`);
      const scopeKey = buildSessionDraftScopeKey(session);
      const original = `Indeterminate prompt ${i}`;
      writeSessionDraft(scopeKey, original);

      let resolveEnqueue!: (ok: boolean) => void;
      const queuePath = remoteQueuePath(session);
      const enqueue = vi.fn(() => new Promise<boolean>((resolve) => { resolveEnqueue = resolve; }));
      const baseQueue = {
        items: [],
        busy: false,
        attachments: [],
        enqueue,
        remove: vi.fn(async () => true),
        steer: vi.fn(async () => true),
        setAttachments: vi.fn(),
        migrateAttachments: vi.fn(),
      } as unknown as AgentHubComposerDockProps['queue'];

      const h = createHarness();
      activeHarnesses.push(h);
      const propsIdle = makeDockProps(session, {
        canDeliverNow: false,
        canEnqueuePrompt: true,
        queue: baseQueue,
      });
      const propsBusy = makeDockProps(session, {
        canDeliverNow: false,
        canEnqueuePrompt: true,
        queue: { ...baseQueue, busy: true } as unknown as AgentHubComposerDockProps['queue'],
      });

      const v1 = renderDock(h, propsIdle);
      const pending = v1.submit({ prompt: original });
      // Re-render while queue.busy = true
      renderDock(h, propsBusy);

      // Indeterminate failure settles
      recordRemoteEnqueueOutcome(queuePath, 'indeterminate');
      resolveEnqueue(false);
      await pending;

      // queue.busy flips back to false -> re-renders dock while promptDraft still holds original
      const vAfter = renderDock(h, propsIdle);
      await vi.advanceTimersByTimeAsync(250);
      win.dispatch('pagehide');

      if (readSessionDraft(scopeKey) !== '') {
        resurrectedCount += 1;
      }

      // User editing clears suppression and persists the new draft normally
      const nextEdit = `Edited after indeterminate ${i}`;
      vAfter.setDraft(nextEdit);
      renderDock(h, propsIdle);
      await vi.advanceTimersByTimeAsync(250);
      expect(readSessionDraft(scopeKey)).toBe(nextEdit);

      unmountHarness(activeHarnesses.pop()!);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
    expect(resurrectedCount).toBe(0);
  });

  it('Scenario 3b: suppresses direct failed_optimistic indeterminate draft across re-renders', async () => {
    vi.useFakeTimers();
    const { win } = installFakeBrowser();
    const session = makeSession('s3-direct');
    const scopeKey = buildSessionDraftScopeKey(session);
    const original = 'Direct indeterminate prompt';
    writeSessionDraft(scopeKey, original);

    let resolveDispatch!: (outcome: boolean | 'failed_optimistic') => void;
    const h = createHarness();
    activeHarnesses.push(h);
    const props = makeDockProps(session, {
      canDeliverNow: true,
      onDispatchPayload: vi.fn(() => new Promise<boolean | 'failed_optimistic'>((resolve) => {
        resolveDispatch = resolve;
      })),
    });

    const v = renderDock(h, props);
    const pending = v.submit({ prompt: original });
    acquireDirectPromptCmdId(session.runnerId, session.hubSessionId, 'cmd-indeterminate');
    resolveDispatch('failed_optimistic');
    await pending;

    renderDock(h, { ...props, cmdBusy: false });
    await vi.advanceTimersByTimeAsync(250);
    win.dispatch('pagehide');
    expect(readSessionDraft(scopeKey)).toBe('');
  });

  it('Scenario 4: blocks queued edit during in-flight direct send and prevents gluing onto suppressed draft (N=20)', async () => {
    let gluedCount = 0;
    for (let i = 0; i < 20; i += 1) {
      resetComposerDraftIsolation();
      installFakeBrowser();
      const session = makeSession(`s4-${i}`);
      const scopeKey = buildSessionDraftScopeKey(session);
      const sentPrompt = `Direct send ${i}`;
      const queuedPrompt = `Queued follow-up ${i}`;
      writeSessionDraft(scopeKey, sentPrompt);

      let resolveDispatch!: (ok: boolean | 'failed_optimistic') => void;
      const removeSpy = vi.fn(async () => true);
      const h = createHarness();
      activeHarnesses.push(h);
      const props = makeDockProps(session, {
        canDeliverNow: true,
        onDispatchPayload: vi.fn(() => new Promise<boolean | 'failed_optimistic'>((resolve) => {
          resolveDispatch = resolve;
        })),
        queue: {
          items: [{
            id: `q-${i}`,
            state: 'waiting',
            command: { text: queuedPrompt },
          }],
          busy: false,
          attachments: [],
          enqueue: vi.fn(async () => true),
          remove: removeSpy,
          steer: vi.fn(async () => true),
          setAttachments: vi.fn(),
          migrateAttachments: vi.fn(),
        } as unknown as AgentHubComposerDockProps['queue'],
      });

      const v1 = renderDock(h, props);
      expect(v1.sendingQueued).toBe(false);

      const pending = v1.submit({ prompt: sentPrompt });
      // Reactive in-flight state must propagate to sendingQueued so Edit button stays disabled
      const vInFlight = renderDock(h, props);
      expect(vInFlight.sendingQueued).toBe(true);

      // Even if handleEditQueued is invoked programmatically, it must bail out before queue.remove
      await vInFlight.editQueued();
      expect(removeSpy).not.toHaveBeenCalled();

      resolveDispatch(true);
      await pending;

      const vDone = renderDock(h, props);
      expect(vDone.sendingQueued).toBe(false);
      if (vDone.promptDraft !== '' || vDone.promptDraft.includes(sentPrompt)) {
        gluedCount += 1;
      }

      // Also verify appendLocalDraft replaces a suppressed_indeterminate draft instead of gluing
      writeSessionDraft(scopeKey, sentPrompt);
      const v2 = renderDock(h, { ...props, canDeliverNow: false, canEnqueuePrompt: true });
      v2.setDraft(sentPrompt);
      renderDock(h, { ...props, canDeliverNow: false, canEnqueuePrompt: true });
      startComposerSubmitIsolation(scopeKey, sentPrompt);
      markComposerDraftIndeterminate(scopeKey);
      const vSuppressed = renderDock(h, props);
      await vSuppressed.editQueued();
      const vEdited = renderDock(h, props);
      if (vEdited.promptDraft !== queuedPrompt || vEdited.promptDraft.includes(sentPrompt)) {
        gluedCount += 1;
      }

      unmountHarness(activeHarnesses.pop()!);
      vi.unstubAllGlobals();
    }
    expect(gluedCount).toBe(0);
  });
});
