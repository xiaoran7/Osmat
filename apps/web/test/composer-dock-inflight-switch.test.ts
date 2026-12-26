/**
 * Behavioral regression tests for `AgentHubComposerDock` in-flight submit lock and
 * cross-remount acceptance sync (`composer-dock-inflight-switch.test.ts`).
 * Covers:
 * - Switch away and back while submit is in-flight -> accepted clears matching draft & quotes on remounted dock.
 * - Re-entrant submit on remounted dock while submit is in-flight is blocked by per-scope lock (single dispatch).
 * - User edits draft or adds a new quote after switching back -> accepted preserves new edits/quotes.
 * - In-flight submit fails (`accepted = false`) or rejects -> lock released in `finally`, draft & quotes preserved for retry.
 * - Delayed unmount of old dock instance does not clobber the newly mounted dock's active handle.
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

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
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
  h.effects = [];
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
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T, getServerSnapshot?: () => T) {
      const h = harnessBox.current;
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      h.cursor++;
      return getSnapshot();
    },
    useContext<T>(ctx: { _currentValue?: T }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      h.cursor++;
      return ctx._currentValue as T;
    },
    useId() {
      const h = harnessBox.current;
      if (!h) return actual.useId();
      return `:h${h.cursor++}:`;
    },
  };
});

import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { buildSessionDraftScopeKey } from '../src/state/useSharedDraft';
import type { QuotedSnippet } from '../src/types/product';
import { readSessionDraft } from '../src/utils/experienceContinuity';
import { AgentHubComposer, type AgentHubComposerSubmitPayload } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps, type ComposerDraftHandoff } from '../src/components/AgentHubComposerDock';
import { ComposerQuotesTray } from '../src/components/ComposerAuxiliaryBars';

const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;

function walk(node: ReactNode, visitor: (el: ReactElement<Record<string, unknown>>) => void): void {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visitor);
    return;
  }
  if (!isValidElement(node)) return;
  const el = node as ReactElement<Record<string, unknown>>;
  visitor(el);
  walk(el.props.children as ReactNode, visitor);
}

function makeRemoteSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: overrides.runnerId ?? 'dev_1',
    hubSessionId: overrides.hubSessionId ?? 'hub_a',
    title: overrides.title ?? 'Session A',
    agent: overrides.agent ?? 'codex',
    workspacePath: overrides.workspacePath ?? '/work/osmat',
    executionState: overrides.executionState ?? 'idle',
    controlConnected: overrides.controlConnected ?? true,
    online: overrides.online ?? true,
    hostGeneration: overrides.hostGeneration ?? 'gen-1',
    currentTurnId: overrides.currentTurnId ?? null,
    providerSessionId: overrides.providerSessionId ?? 'prov-1',
    model: overrides.model ?? 'gpt-5.4',
    totalTokens: overrides.totalTokens ?? 0,
    lastEventAtMs: overrides.lastEventAtMs ?? 1_700_000_000_000,
  };
}

function installFakeDom() {
  const storage = () => {
    const data = new Map<string, string>();
    return {
      get length() { return data.size; },
      key: (index: number) => Array.from(data.keys())[index] ?? null,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
      clear: () => { data.clear(); },
    };
  };
  const noop = () => {};
  vi.stubGlobal('document', {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: noop,
    removeEventListener: noop,
  });
  vi.stubGlobal('window', {
    localStorage: storage(),
    sessionStorage: storage(),
    location: new URL('http://localhost/'),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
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

function makeDockProps(
  session: RemoteSessionInfo,
  handoffRef: { current: ComposerDraftHandoff | null },
  onDispatchPayload: AgentHubComposerDockProps['onDispatchPayload'],
  overrides: Partial<AgentHubComposerDockProps> = {},
): AgentHubComposerDockProps {
  const scopeKey = buildSessionDraftScopeKey(session);
  return {
    agentHub: {
      activeItems: [],
      startingTurn: false,
      controlPhase: 'idle',
      pushToast: vi.fn(),
      sendSessionCommand: vi.fn(async () => true),
      queue: {
        items: [],
        busy: false,
        attachments: [],
        setAttachments: vi.fn(),
        enqueue: vi.fn(async () => true),
        remove: vi.fn(async () => true),
        steer: vi.fn(async () => true),
      },
    } as unknown as AgentHubComposerDockProps['agentHub'],
    session,
    sessionScopeKey: scopeKey,
    draftHandoffRef: handoffRef,
    runnerLabel: 'PC-1',
    modelOptions: [],
    codexGoal: false,
    canSendGoalNow: false,
    isMobile: false,
    isEn: true,
    isRemoteRunning: false,
    cmdBusy: false,
    controlPending: false,
    browserOnline: true,
    canDeliverNow: true,
    canEnqueuePrompt: true,
    canSteer: false,
    syncDrafts: false,
    onDispatchPayload,
    ...overrides,
  };
}

function renderDock(h: HookHarness, props: AgentHubComposerDockProps) {
  const tree = renderWithHarness(h, () => DockFn(props));
  flushEffects(h);
  let quotes: ReadonlyArray<QuotedSnippet> = [];
  let composerProps: Record<string, unknown> | null = null;
  walk(tree, (el) => {
    if (el.type === ComposerQuotesTray) quotes = el.props.quotes as ReadonlyArray<QuotedSnippet>;
    if (el.type === AgentHubComposer) composerProps = el.props;
  });
  return {
    quotes,
    promptDraft: composerProps!.promptDraft as string,
    setDraft: composerProps!.onPromptDraftChange as (next: string) => void,
    submit: composerProps!.onSubmitPrompt as (payload: AgentHubComposerSubmitPayload, queue?: boolean) => Promise<void>,
  };
}

const activeHarnesses: HookHarness[] = [];
afterEach(() => {
  while (activeHarnesses.length > 0) unmountHarness(activeHarnesses.pop()!);
  vi.unstubAllGlobals();
});

describe('AgentHubComposerDock in-flight submit sync and re-entrancy lock', () => {
  it('clears matching draft and quotes on the remounted dock after switching away and back while submit is in-flight', async () => {
    installFakeDom();
    const sessionA = makeRemoteSession({ hubSessionId: 'hub_inflight_clear' });
    const scopeKey = buildSessionDraftScopeKey(sessionA);
    const deferred = createDeferred<boolean>();
    const dispatched: AgentHubComposerSubmitPayload[] = [];
    const handoffRef: { current: ComposerDraftHandoff | null } = { current: null };
    const props = makeDockProps(sessionA, handoffRef, async (payload) => {
      dispatched.push(payload);
      return deferred.promise;
    });

    // Mount Dock A1, enter draft & quote, and start in-flight submit
    const dockA1 = createHarness();
    activeHarnesses.push(dockA1);
    const v1 = renderDock(dockA1, props);
    v1.setDraft('Deploy v2 to staging');
    handoffRef.current!.addQuote!('Assistant', 'Check staging rollout');
    const v1Ready = renderDock(dockA1, props);
    expect(v1Ready.promptDraft).toBe('Deploy v2 to staging');
    expect(v1Ready.quotes).toHaveLength(1);

    const submitPromise = v1Ready.submit({ prompt: 'Deploy v2 to staging' });
    expect(dispatched).toHaveLength(1);

    // Switch away (unmount Dock A1 -> flushes draft to localStorage; quotes remain in remoteQuotesByScope)
    unmountHarness(dockA1);
    expect(readSessionDraft(scopeKey)).toBe('Deploy v2 to staging');

    // Switch back (mount fresh Dock A2 -> restores draft & quotes)
    const dockA2 = createHarness();
    activeHarnesses.push(dockA2);
    const v2BeforeAccept = renderDock(dockA2, props);
    expect(v2BeforeAccept.promptDraft).toBe('Deploy v2 to staging');
    expect(v2BeforeAccept.quotes).toHaveLength(1);

    // Dock A1 receives accepted = true -> must sync-clear Dock A2 and persisted draft
    deferred.resolve(true);
    await submitPromise;

    const v2AfterAccept = renderDock(dockA2, props);
    expect(v2AfterAccept.promptDraft).toBe('');
    expect(v2AfterAccept.quotes).toHaveLength(0);
    expect(readSessionDraft(scopeKey)).toBe('');
    expect(dispatched).toHaveLength(1);
  });

  it('blocks re-entrant submits on the remounted dock for the same scope while allowing other scopes', async () => {
    installFakeDom();
    const sessionA = makeRemoteSession({ hubSessionId: 'hub_inflight_lock_a' });
    const sessionB = makeRemoteSession({ hubSessionId: 'hub_inflight_lock_b' });
    const deferredA = createDeferred<boolean>();
    const dispatchedA: AgentHubComposerSubmitPayload[] = [];
    const dispatchedB: AgentHubComposerSubmitPayload[] = [];
    const handoffA: { current: ComposerDraftHandoff | null } = { current: null };
    const handoffB: { current: ComposerDraftHandoff | null } = { current: null };
    const propsA = makeDockProps(sessionA, handoffA, async (payload) => {
      dispatchedA.push(payload);
      return deferredA.promise;
    });
    const propsB = makeDockProps(sessionB, handoffB, async (payload) => {
      dispatchedB.push(payload);
      return true;
    });

    const dockA1 = createHarness();
    activeHarnesses.push(dockA1);
    const v1 = renderDock(dockA1, propsA);
    v1.setDraft('Deploy v2 to staging');
    const v1Ready = renderDock(dockA1, propsA);
    const submitA1 = v1Ready.submit({ prompt: 'Deploy v2 to staging' });
    expect(dispatchedA).toHaveLength(1);

    // Unmount Dock A1 and remount Dock A2 while submitA1 is still in-flight
    unmountHarness(dockA1);
    const dockA2 = createHarness();
    activeHarnesses.push(dockA2);
    const v2 = renderDock(dockA2, propsA);

    // Re-entrant click on Dock A2 must be blocked by inFlightSubmitScopes
    await v2.submit({ prompt: 'Deploy v2 to staging' });
    expect(dispatchedA).toHaveLength(1);

    // Different session scope B is not blocked by scope A's lock
    const dockB = createHarness();
    activeHarnesses.push(dockB);
    const vB = renderDock(dockB, propsB);
    vB.setDraft('Ping B');
    const vBReady = renderDock(dockB, propsB);
    await vBReady.submit({ prompt: 'Ping B' });
    expect(dispatchedB).toHaveLength(1);

    deferredA.resolve(true);
    await submitA1;
    const v2After = renderDock(dockA2, propsA);
    expect(v2After.promptDraft).toBe('');
    expect(dispatchedA).toHaveLength(1);
  });

  it('preserves new draft edits and newly added quotes entered on the remounted dock before acceptance', async () => {
    installFakeDom();
    const sessionA = makeRemoteSession({ hubSessionId: 'hub_inflight_preserve' });
    const scopeKey = buildSessionDraftScopeKey(sessionA);
    const deferred = createDeferred<boolean>();
    const handoffRef: { current: ComposerDraftHandoff | null } = { current: null };
    const props = makeDockProps(sessionA, handoffRef, async () => deferred.promise);

    const dockA1 = createHarness();
    activeHarnesses.push(dockA1);
    const v1 = renderDock(dockA1, props);
    v1.setDraft('Deploy v2 to staging');
    handoffRef.current!.addQuote!('Assistant', 'Original quote');
    const v1Ready = renderDock(dockA1, props);
    const submitPromise = v1Ready.submit({ prompt: 'Deploy v2 to staging' });

    unmountHarness(dockA1);

    // Switch back to Dock A2, edit the draft and append a second quote before Dock A1 resolves
    const dockA2 = createHarness();
    activeHarnesses.push(dockA2);
    const v2 = renderDock(dockA2, props);
    v2.setDraft('Next follow-up draft');
    handoffRef.current!.addQuote!('User', 'New quote added after switch');
    const v2Edited = renderDock(dockA2, props);
    expect(v2Edited.promptDraft).toBe('Next follow-up draft');
    expect(v2Edited.quotes).toHaveLength(2);

    deferred.resolve(true);
    await submitPromise;

    // Only the submitted quote is removed; new draft and new quote are preserved
    const v2After = renderDock(dockA2, props);
    expect(v2After.promptDraft).toBe('Next follow-up draft');
    expect(v2After.quotes).toHaveLength(1);
    expect(v2After.quotes[0]!.text).toBe('New quote added after switch');
    expect(readSessionDraft(scopeKey)).not.toBe('');
  });

  it('releases the scope lock and preserves draft and quotes for retry when in-flight submit fails or rejects', async () => {
    installFakeDom();
    const sessionA = makeRemoteSession({ hubSessionId: 'hub_inflight_fail' });
    const firstAttempt = createDeferred<boolean>();
    const dispatched: AgentHubComposerSubmitPayload[] = [];
    let attempt = 0;
    const handoffRef: { current: ComposerDraftHandoff | null } = { current: null };
    const props = makeDockProps(sessionA, handoffRef, async (payload) => {
      dispatched.push(payload);
      attempt += 1;
      if (attempt === 1) return firstAttempt.promise;
      if (attempt === 2) throw new Error('network down');
      return true;
    });

    const dockA1 = createHarness();
    activeHarnesses.push(dockA1);
    const v1 = renderDock(dockA1, props);
    v1.setDraft('Retryable prompt');
    handoffRef.current!.addQuote!('Assistant', 'Keep this quote');
    const v1Ready = renderDock(dockA1, props);
    const firstPromise = v1Ready.submit({ prompt: 'Retryable prompt' });

    unmountHarness(dockA1);
    const dockA2 = createHarness();
    activeHarnesses.push(dockA2);
    renderDock(dockA2, props);

    // 1) First attempt returns accepted = false -> draft & quote preserved, lock released
    firstAttempt.resolve(false);
    await firstPromise;
    const v2AfterFalse = renderDock(dockA2, props);
    expect(v2AfterFalse.promptDraft).toBe('Retryable prompt');
    expect(v2AfterFalse.quotes).toHaveLength(1);

    // 2) Second attempt throws -> lock still released in finally, draft & quote preserved
    await expect(v2AfterFalse.submit({ prompt: 'Retryable prompt' })).rejects.toThrow('network down');
    const v2AfterThrow = renderDock(dockA2, props);
    expect(v2AfterThrow.promptDraft).toBe('Retryable prompt');
    expect(v2AfterThrow.quotes).toHaveLength(1);

    // 3) Third attempt succeeds -> draft & quote cleared
    await v2AfterThrow.submit({ prompt: 'Retryable prompt' });
    const v2AfterRetry = renderDock(dockA2, props);
    expect(v2AfterRetry.promptDraft).toBe('');
    expect(v2AfterRetry.quotes).toHaveLength(0);
    expect(dispatched).toHaveLength(3);
  });

  it('does not let a delayed unmount of Dock A1 clobber Dock A2 registration in activeDockByScope', async () => {
    installFakeDom();
    const sessionA = makeRemoteSession({ hubSessionId: 'hub_delayed_unmount' });
    const deferred = createDeferred<boolean>();
    const handoffRef: { current: ComposerDraftHandoff | null } = { current: null };
    const props = makeDockProps(sessionA, handoffRef, async () => deferred.promise);

    const dockA1 = createHarness();
    activeHarnesses.push(dockA1);
    const v1 = renderDock(dockA1, props);
    v1.setDraft('Delayed cleanup check');
    const v1Ready = renderDock(dockA1, props);
    const submitPromise = v1Ready.submit({ prompt: 'Delayed cleanup check' });

    // Mount Dock A2 BEFORE Dock A1 cleanup runs
    const dockA2 = createHarness();
    activeHarnesses.push(dockA2);
    const v2 = renderDock(dockA2, props);
    v2.setDraft('Delayed cleanup check');
    renderDock(dockA2, props);

    // Delayed unmount of Dock A1 must NOT delete Dock A2's handle
    unmountHarness(dockA1);

    deferred.resolve(true);
    await submitPromise;

    const v2After = renderDock(dockA2, props);
    expect(v2After.promptDraft).toBe('');
  });
});
