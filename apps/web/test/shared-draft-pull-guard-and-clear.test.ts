/**
 * Regression tests for remote shared draft pull guard during active input (IME / voice / selection),
 * post-unmount `sharedDraft.clear()` dirty persistence, and legacy key cleanup on scoped clear.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  subscriptions: Array<{ subscribe: (onStoreChange: () => void) => () => void; unsubscribe?: () => void }>;
  storeNotifications: number;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    pendingEffects: [],
    subscriptions: [],
    storeNotifications: 0,
  };
}

function flushEffects(h: HookHarness) {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = h.effects[item.index];
    if (prev?.cleanup) prev.cleanup();
    const cleanup = item.create();
    h.effects[item.index] = { deps: item.deps, cleanup };
  }
}

function unmountHarness(h: HookHarness) {
  for (const eff of h.effects) {
    if (eff?.cleanup) eff.cleanup();
  }
  for (const sub of h.subscriptions) {
    if (sub?.unsubscribe) sub.unsubscribe();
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
      const h = activeHarness;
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
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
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
      const h = activeHarness;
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
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ index: idx, create, deps });
      }
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ index: idx, create, deps });
      }
    },
    useId() {
      const h = activeHarness;
      if (!h) return actual.useId();
      return `:r${h.cursor++}:`;
    },
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ): T {
      const h = activeHarness;
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      const idx = h.cursor++;
      const prev = h.subscriptions[idx];
      if (!prev || prev.subscribe !== subscribe) {
        prev?.unsubscribe?.();
        const unsubscribe = subscribe(() => {
          h.storeNotifications += 1;
        });
        h.subscriptions[idx] = { subscribe, unsubscribe };
      }
      return getSnapshot();
    },
  };
});

import { AgentHubComposer } from '../src/components/AgentHubComposer';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  buildDraftStorageKey,
  buildSessionDraftScopeKey,
  clearScopedSessionDraft,
  createSharedDraftSync,
  draftAction,
  getDraftEndpointCapability,
  legacySessionDraftScopeKey,
  readScopedSessionDraft,
  resetDraftEndpointCapabilities,
  setDraftEndpointCapability,
  useSharedDraft,
  type SharedDraftSnapshot,
  type SharedDraftStatus,
} from '../src/state/useSharedDraft';
import { resetRemotePreferenceStateForTest } from '../src/state/remoteSessionPreferences';
import { remoteQueuePath } from '../src/state/useRemotePromptQueue';
import { writeSessionDraft } from '../src/utils/experienceContinuity';
import { createImeCompositionGuard } from '../src/utils/useImeCompositionGuard';

function stubStorageWindow() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  vi.stubGlobal('window', {
    localStorage: storage,
    sessionStorage: storage,
    location: new URL('http://localhost/'),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  return { store };
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  const children = el.props?.children as ReactNode;
  return children ? findElement(children, predicate) : null;
}

function createMockDraftServer(initial: SharedDraftSnapshot, opts?: { deferDraft?: boolean }) {
  let draft: SharedDraftSnapshot = { ...initial };
  const calls: object[] = [];
  let conflicts = 0;
  let resolveDraft!: (snap: SharedDraftSnapshot) => void;
  const requestFn = async (_p: string, body: object): Promise<SharedDraftSnapshot> => {
    calls.push(body);
    const req = body as { action: string; text?: string; revision?: number };
    if (req.action === 'draft') {
      return opts?.deferDraft ? new Promise<SharedDraftSnapshot>((r) => { resolveDraft = r; }) : { ...draft };
    }
    if (req.revision !== draft.revision) {
      conflicts += 1;
      throw Object.assign(new Error('draft_conflict'), { status: 409, code: 'draft_conflict', payload: { ...draft } });
    }
    draft = { revision: draft.revision + 1, text: req.text ?? '' };
    return { ...draft };
  };
  return {
    calls,
    requestFn,
    resolveDraft: (snap: SharedDraftSnapshot = draft) => { resolveDraft({ ...snap }); },
    getDraft: () => draft,
    setDraft: (next: SharedDraftSnapshot) => { draft = { ...next }; },
    getConflicts: () => conflicts,
  };
}

describe('Shared draft pull guard & clear cleanup regressions', () => {
  beforeEach(() => {
    resetDraftEndpointCapabilities();
    resetRemotePreferenceStateForTest();
    stubStorageWindow();
  });

  afterEach(() => {
    activeHarness = null;
    resetDraftEndpointCapabilities();
    resetRemotePreferenceStateForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('exposes active composition state from createImeCompositionGuard across start, end, blur, and reset', () => {
    const guard = createImeCompositionGuard();
    expect(guard.isComposing()).toBe(false);

    guard.onCompositionStart();
    expect(guard.isComposing()).toBe(true);

    guard.onCompositionEnd({ timeStamp: 100 });
    expect(guard.isComposing()).toBe(false);

    guard.onCompositionStart();
    expect(guard.isComposing()).toBe(true);
    guard.onBlur();
    expect(guard.isComposing()).toBe(false);

    guard.onCompositionStart();
    expect(guard.isComposing()).toBe(true);
    guard.reset();
    expect(guard.isComposing()).toBe(false);
  });

  it('defers remote pull while active input (IME / voice / selection) is in progress and reconciles cleanly after it ends', async () => {
    vi.useFakeTimers();
    const path = '/sessions/pc/hub-ime/queue';
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    let text = 'local draft';
    let inputActive = true;
    let lastStatus: SharedDraftStatus = 'idle';
    let conflict: SharedDraftSnapshot | null = null;
    const setText = vi.fn((next: string) => { text = next; });
    const server = createMockDraftServer({ revision: 2, text: 'remote updated draft' });

    window.localStorage.setItem(buildDraftStorageKey(path, scope), JSON.stringify({ revision: 1, dirty: false }));

    const engine = createSharedDraftSync({
      path,
      storageKey: buildDraftStorageKey(path, scope),
      endpoint: scope.endpoint,
      getText: () => text,
      setText,
      isInputActive: () => inputActive,
      onConflict: (c) => { conflict = c; },
      onStatus: (s) => { lastStatus = s; },
      requestFn: server.requestFn,
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);
    // Pull must be deferred while input is active: textarea value untouched
    expect(setText).not.toHaveBeenCalled();
    expect(text).toBe('local draft');
    expect(server.calls).toEqual([{ action: 'draft' }]);

    // While input stays active across debounce windows, no redundant draft fetches are sent
    await vi.advanceTimersByTimeAsync(1_950);
    expect(setText).not.toHaveBeenCalled();
    expect(server.calls).toHaveLength(1);

    // Once active input ends, deferred pull reconciles without manual reload
    inputActive = false;
    await vi.advanceTimersByTimeAsync(650);
    expect(setText).toHaveBeenCalledWith('remote updated draft');
    expect(text).toBe('remote updated draft');
    expect(lastStatus).toBe('synced');
    expect(conflict).toBeNull();

    // If user commits a local edit while another pull is deferred, conflict is preserved instead of clobbering
    server.setDraft({ revision: 3, text: 'other device edit' });
    inputActive = true;
    await engine.reconcile();
    expect(text).toBe('remote updated draft');

    text = 'remote updated draft 你好';
    inputActive = false;
    engine.notifyLocalChange(false);
    await vi.advanceTimersByTimeAsync(650);
    expect(text).toBe('remote updated draft 你好');
    expect(conflict).toEqual({ revision: 3, text: 'other device edit' });
    expect(lastStatus).toBe('conflict');
    engine.stop();
  });

  it('persists dirty: true when sharedDraft.clear() runs after unmount so returning pushes empty draft instead of pulling sent prompt', async () => {
    const { store } = stubStorageWindow();
    const session: RemoteSessionInfo = {
      runnerId: 'dev_pc',
      hubSessionId: 'hub-unmount-1',
      agent: 'codex',
      workspacePath: 'ws-1',
      title: 'Unmount clear',
      online: true,
      controlConnected: true,
      executionState: 'idle',
    };
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = remoteQueuePath(session);
    const storageKey = buildDraftStorageKey(path, scope);
    store.set(storageKey, JSON.stringify({ revision: 1, dirty: false }));

    const harness = createHookHarness();
    activeHarness = harness;
    const result = useSharedDraft(session, true, 'sent-prompt', vi.fn(), scope);
    flushEffects(harness);

    // Verify useSyncExternalStore subscription is active while mounted and cleaned up on unmount
    expect(result.capability).toBe('unknown');
    setDraftEndpointCapability(scope.endpoint, 'supported');
    expect(harness.storeNotifications).toBe(1);

    // Simulate switching sessions while send is in flight: unmount clears engineRef.current & unsubscribes
    unmountHarness(harness);
    setDraftEndpointCapability(scope.endpoint, 'unsupported');
    expect(harness.storeNotifications).toBe(1);

    // In-flight send resolves after unmount and calls sharedDraft.clear()
    result.clear();

    const persisted = JSON.parse(store.get(storageKey) ?? 'null') as { revision: number; dirty: boolean } | null;
    expect(persisted).toEqual({ revision: 1, dirty: true });
    expect(draftAction('', { text: 'sent-prompt', revision: 1 }, persisted)).toBe('push');

    // Also verify when no prior sync entry existed before unmount while enabled
    store.delete(storageKey);
    result.clear();
    expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 0, dirty: true });
  });

  it('deletes legacy draft key when clearing a scoped draft in anonymous or local scope, while isolating explicit accounts', () => {
    const session = { runnerId: 'pc-1', hubSessionId: 'hub-legacy-1' };
    const anonScope = { endpoint: 'https://gw.example.com', account: 'anonymous', explicitAccount: false };
    const localScope = { endpoint: 'https://gw.example.com', account: 'local' };
    const explicitScope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };

    // 1. Anonymous scope with both scoped and legacy keys
    writeSessionDraft(buildSessionDraftScopeKey(session, anonScope), 'legacy-draft-that-should-stay-cleared');
    writeSessionDraft(legacySessionDraftScopeKey(session), 'legacy-draft-that-should-stay-cleared');
    clearScopedSessionDraft(session, anonScope, 'legacy-draft-that-should-stay-cleared');
    expect(readScopedSessionDraft(session, anonScope)).toBe('');

    // 2. Local scope where legacy key still holds older text after user edited scoped draft
    writeSessionDraft(buildSessionDraftScopeKey(session, localScope), 'edited-before-send');
    writeSessionDraft(legacySessionDraftScopeKey(session), 'older-legacy-text');
    clearScopedSessionDraft(session, localScope, 'edited-before-send');
    expect(readScopedSessionDraft(session, localScope)).toBe('');

    // 3. Preserves newer draft if expectedText does not match current scoped draft
    writeSessionDraft(buildSessionDraftScopeKey(session, anonScope), 'newer-draft');
    writeSessionDraft(legacySessionDraftScopeKey(session), 'stale-legacy');
    clearScopedSessionDraft(session, anonScope, 'older-sent-prompt');
    expect(readScopedSessionDraft(session, anonScope)).toBe('newer-draft');

    // 4. Explicit account clear never deletes anonymous/local legacy key
    writeSessionDraft(buildSessionDraftScopeKey(session, anonScope), '');
    writeSessionDraft(buildSessionDraftScopeKey(session, explicitScope), 'alice-draft');
    writeSessionDraft(legacySessionDraftScopeKey(session), 'local-legacy-draft');
    clearScopedSessionDraft(session, explicitScope, 'alice-draft');
    expect(readScopedSessionDraft(session, explicitScope)).toBe('');
    expect(readScopedSessionDraft(session, anonScope)).toBe('local-legacy-draft');
  });

  it('wires AgentHubComposer isInputActiveRef to IME composition and non-empty textarea selection', () => {
    const session: RemoteSessionInfo = {
      runnerId: 'dev_1',
      hubSessionId: 'hub_active_input',
      title: 'Active input',
      agent: 'codex',
      workspacePath: 'ws-1',
      executionState: 'idle',
      controlConnected: true,
      hostGeneration: 'gen-1',
      online: true,
    };
    const isInputActiveRef = { current: () => false };
    const harness = createHookHarness();
    activeHarness = harness;

    const RawComposer = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const tree = RawComposer({
      session,
      runnerLabel: 'pc',
      isMobile: false,
      isEn: false,
      isRemoteRunning: false,
      cmdBusy: false,
      browserOnline: true,
      promptDraft: 'hello world',
      queuedPrompt: '',
      attachments: [],
      setAttachments: vi.fn(),
      onPromptDraftChange: vi.fn(),
      onSubmitPrompt: vi.fn(async () => {}),
      onInterrupt: vi.fn(),
      onFlushQueuedNow: vi.fn(),
      onEditQueued: vi.fn(),
      onCancelQueued: vi.fn(),
      isInputActiveRef,
    });
    flushEffects(harness);

    const textarea = findElement(tree, (el) => el.type === 'textarea')!;
    const textareaRef = textarea.props.ref as { current: Partial<HTMLTextAreaElement> | null };
    textareaRef.current = { selectionStart: 5, selectionEnd: 5 };

    expect(isInputActiveRef.current()).toBe(false);

    // Active IME composition
    (textarea.props.onCompositionStart as () => void)();
    expect(isInputActiveRef.current()).toBe(true);
    (textarea.props.onCompositionEnd as (e: { timeStamp: number; currentTarget: Partial<HTMLTextAreaElement> }) => void)({
      timeStamp: 100,
      currentTarget: { selectionStart: 5, selectionEnd: 5, value: 'hello world' },
    });
    expect(isInputActiveRef.current()).toBe(false);

    // Focused textarea with collapsed caret is active; blurred textarea with retained selection is not
    const prevDocument = (globalThis as { document?: unknown }).document;
    const focusedEl = { selectionStart: 5, selectionEnd: 5 };
    textareaRef.current = focusedEl;
    (globalThis as { document?: unknown }).document = { activeElement: focusedEl };
    expect(isInputActiveRef.current()).toBe(true);
    textareaRef.current = { selectionStart: 0, selectionEnd: 5 };
    expect(isInputActiveRef.current()).toBe(false);
    (globalThis as { document?: unknown }).document = prevDocument;

    // Unmount resets predicate safely
    unmountHarness(harness);
    expect(isInputActiveRef.current()).toBe(false);
  });

  it('persists saved.revision on unmount during in-flight save_draft (initial-push & dirty-save) without false 409 or stale UI callbacks', async () => {
    vi.useFakeTimers();
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };

    for (const mode of ['initial-push', 'dirty-save'] as const) {
      resetDraftEndpointCapabilities();
      const { store } = stubStorageWindow();
      const path = `/sessions/pc/hub-unmount-${mode}/queue`;
      const storageKey = buildDraftStorageKey(path, scope);
      if (mode === 'dirty-save') {
        store.set(storageKey, JSON.stringify({ revision: 0, dirty: true }));
      }

      let serverDraft: SharedDraftSnapshot = { revision: 0, text: '' };
      let text1 = 'hello';
      let resolveSave!: (snap: SharedDraftSnapshot) => void;
      const onStatus1 = vi.fn();
      const onConflict1 = vi.fn();

      const engine1 = createSharedDraftSync({
        path,
        storageKey,
        endpoint: scope.endpoint,
        getText: () => text1,
        setText: (v) => { text1 = v; },
        onConflict: onConflict1,
        onStatus: onStatus1,
        requestFn: async (_p, body) => {
          const req = body as { action: string; text?: string; revision?: number };
          if (req.action === 'draft') return { ...serverDraft };
          return new Promise<SharedDraftSnapshot>((resolve) => {
            resolveSave = resolve;
          });
        },
      });

      engine1.start();
      await vi.advanceTimersByTimeAsync(0);
      const statusCallsBeforeStop = onStatus1.mock.calls.length;
      const conflictCallsBeforeStop = onConflict1.mock.calls.length;

      // Switch sessions while save_draft is still in flight
      engine1.stop();
      serverDraft = { revision: 1, text: 'hello' };
      resolveSave({ ...serverDraft });
      await Promise.resolve();
      await Promise.resolve();

      // Acknowledged revision persisted, while unmounted callbacks/capability were skipped
      expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 1, dirty: false });
      expect(onStatus1.mock.calls.length).toBe(statusCallsBeforeStop);
      expect(onConflict1.mock.calls.length).toBe(conflictCallsBeforeStop);
      if (mode === 'dirty-save') {
        expect(getDraftEndpointCapability(scope.endpoint)).toBe('unknown');
      }

      // Return to the session and continue editing: saves cleanly in 1 request with zero 409 conflicts
      let text2 = 'hello';
      let conflict2: SharedDraftSnapshot | null = null;
      let status2: SharedDraftStatus = 'idle';
      const server2 = createMockDraftServer(serverDraft);

      const engine2 = createSharedDraftSync({
        path,
        storageKey,
        endpoint: scope.endpoint,
        getText: () => text2,
        setText: (v) => { text2 = v; },
        onConflict: (c) => { conflict2 = c; },
        onStatus: (s) => { status2 = s; },
        requestFn: server2.requestFn,
      });

      engine2.start();
      await vi.advanceTimersByTimeAsync(0);
      server2.calls.length = 0;

      text2 = 'hello world';
      engine2.notifyLocalChange(false);
      await vi.advanceTimersByTimeAsync(650);

      expect(server2.getConflicts()).toBe(0);
      expect(conflict2).toBeNull();
      expect(status2).toBe('synced');
      expect(server2.calls).toEqual([{ action: 'save_draft', text: 'hello world', revision: 1 }]);
      expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 2, dirty: false });
      engine2.stop();
    }
  });

  it('preserves dirty: true when local text changes or clears after unmount while save_draft is in flight', async () => {
    vi.useFakeTimers();
    const { store } = stubStorageWindow();
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = '/sessions/pc/hub-unmount-dirty/queue';
    const storageKey = buildDraftStorageKey(path, scope);
    store.set(storageKey, JSON.stringify({ revision: 0, dirty: true }));

    let text = 'hello';
    let resolveSave!: (snap: SharedDraftSnapshot) => void;
    const engine = createSharedDraftSync({
      path,
      storageKey,
      endpoint: scope.endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: vi.fn(),
      onStatus: vi.fn(),
      requestFn: async () => new Promise<SharedDraftSnapshot>((resolve) => { resolveSave = resolve; }),
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);
    engine.stop();

    // User clears (or edits) the draft after unmount before save_draft settles
    text = '';
    resolveSave({ revision: 1, text: 'hello' });
    await Promise.resolve();
    await Promise.resolve();

    const persisted = JSON.parse(store.get(storageKey) ?? 'null') as { revision: number; dirty: boolean } | null;
    expect(persisted).toEqual({ revision: 1, dirty: true });
    expect(draftAction('', { revision: 1, text: 'hello' }, persisted)).toBe('push');
  });

  it('enforces monotonic revision guard, preserves equal-revision dirty flag, and skips mismatched acks after unmount', async () => {
    vi.useFakeTimers();
    const { store } = stubStorageWindow();
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = '/sessions/pc/hub-unmount-guard/queue';
    const storageKey = buildDraftStorageKey(path, scope);

    const startAndStopDeferredSave = async (textVal: string, onConflict = vi.fn(), onStatus = vi.fn()) => {
      store.set(storageKey, JSON.stringify({ revision: 0, dirty: true }));
      let resolveSave!: (snap: SharedDraftSnapshot) => void;
      const engine = createSharedDraftSync({
        path,
        storageKey,
        endpoint: scope.endpoint,
        getText: () => textVal,
        setText: vi.fn(),
        onConflict,
        onStatus,
        requestFn: async () => new Promise<SharedDraftSnapshot>((resolve) => { resolveSave = resolve; }),
      });
      engine.start();
      await vi.advanceTimersByTimeAsync(0);
      const statusCallsBeforeStop = onStatus.mock.calls.length;
      engine.stop();
      return { resolveSave, statusCallsBeforeStop };
    };

    // 1. Stale late ack never regresses a higher revision already persisted in localStorage
    const stale = await startAndStopDeferredSave('v1');
    store.set(storageKey, JSON.stringify({ revision: 3, dirty: false }));
    stale.resolveSave({ revision: 1, text: 'v1' });
    await Promise.resolve();
    await Promise.resolve();
    expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 3, dirty: false });

    // 2. Existing dirty flag on the same revision is preserved
    const sameRev = await startAndStopDeferredSave('v1');
    store.set(storageKey, JSON.stringify({ revision: 1, dirty: true }));
    sameRev.resolveSave({ revision: 1, text: 'v1' });
    await Promise.resolve();
    await Promise.resolve();
    expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 1, dirty: true });

    // 3. Mismatched saved.text after unmount skips both remember(...) and UI conflict callbacks
    const onConflict = vi.fn();
    const onStatus = vi.fn();
    const mismatch = await startAndStopDeferredSave('local-v1', onConflict, onStatus);
    mismatch.resolveSave({ revision: 2, text: 'other-device-text' });
    await Promise.resolve();
    await Promise.resolve();
    expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 0, dirty: true });
    expect(onConflict).not.toHaveBeenCalled();
    expect(onStatus.mock.calls.length).toBe(mismatch.statusCallsBeforeStop);
  });

  it('preserves dirty for a newly mounted same-scope edit when an unmounted save_draft receipt returns, and pushes on next reconcile', async () => {
    vi.useFakeTimers();
    const { store } = stubStorageWindow();
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = '/sessions/pc/hub-remount-edit-race/queue';
    const storageKey = buildDraftStorageKey(path, scope);
    store.set(storageKey, JSON.stringify({ revision: 1, dirty: true }));

    let serverDraft: SharedDraftSnapshot = { revision: 1, text: 'old' };
    const text1 = 'A';
    let resolveOldSave!: (snap: SharedDraftSnapshot) => void;
    const engine1 = createSharedDraftSync({
      path,
      storageKey,
      endpoint: scope.endpoint,
      getText: () => text1,
      setText: vi.fn(),
      onConflict: vi.fn(),
      onStatus: vi.fn(),
      requestFn: async () => new Promise<SharedDraftSnapshot>((resolve) => { resolveOldSave = resolve; }),
    });

    engine1.start();
    await vi.advanceTimersByTimeAsync(0);
    // Unmount old instance while save_draft('A', rev=1) is still in flight; engine1's getText() stays 'A'
    engine1.stop();

    // New instance mounts on the same scope and user edits to 'B' before old receipt returns
    let text2 = 'A';
    let conflict2: SharedDraftSnapshot | null = null;
    let status2: SharedDraftStatus = 'idle';
    const server2 = createMockDraftServer(serverDraft);

    const engine2 = createSharedDraftSync({
      path,
      storageKey,
      endpoint: scope.endpoint,
      getText: () => text2,
      setText: (v) => { text2 = v; },
      onConflict: (c) => { conflict2 = c; },
      onStatus: (s) => { status2 = s; },
      requestFn: server2.requestFn,
    });

    text2 = 'B';
    engine2.notifyLocalChange(false);
    expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 1, dirty: true });

    // Old in-flight save_draft('A', rev=1) settles with rev=2 while new instance holds unsaved 'B'
    server2.setDraft({ revision: 2, text: 'A' });
    resolveOldSave({ ...server2.getDraft() });
    await Promise.resolve();
    await Promise.resolve();

    const persistedAfterOldAck = JSON.parse(store.get(storageKey) ?? 'null') as { revision: number; dirty: boolean } | null;
    expect(persistedAfterOldAck).toEqual({ revision: 2, dirty: true });
    expect(draftAction(text2, server2.getDraft(), persistedAfterOldAck)).toBe('push');

    // Reconcile on the new instance pushes 'B' at rev=2 instead of pulling 'A' over 'B'
    await engine2.reconcile();
    expect(text2).toBe('B');
    expect(server2.getConflicts()).toBe(0);
    expect(conflict2).toBeNull();
    expect(status2).toBe('synced');
    expect(server2.calls).toEqual([{ action: 'save_draft', text: 'B', revision: 2 }]);
    expect(server2.getDraft()).toEqual({ revision: 3, text: 'B' });
    expect(JSON.parse(store.get(storageKey) ?? 'null')).toEqual({ revision: 3, dirty: false });
    engine2.stop();
  });

  async function runInFlightInitialPullEdit(remoteBeforeEdit: SharedDraftSnapshot) {
    vi.useFakeTimers();
    const { store } = stubStorageWindow();
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const path = `/sessions/pc/hub-init-pull-${remoteBeforeEdit.text ? 'diverge' : 'empty'}/queue`;
    const storageKey = buildDraftStorageKey(path, scope);
    const server = createMockDraftServer(remoteBeforeEdit, { deferDraft: true });
    let text = '';
    let conflict: SharedDraftSnapshot | null = null;
    let status: SharedDraftStatus = 'idle';
    const engine = createSharedDraftSync({
      path,
      storageKey,
      endpoint: scope.endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: (c) => { conflict = c; },
      onStatus: (s) => { status = s; },
      requestFn: server.requestFn,
    });
    engine.start();
    await vi.advanceTimersByTimeAsync(0);
    text = 'fix auth race';
    engine.notifyLocalChange(false);
    server.resolveDraft();
    await vi.advanceTimersByTimeAsync(650);
    engine.stop();
    return { text, conflict, status, server, persisted: JSON.parse(store.get(storageKey) ?? 'null') };
  }

  it('adopts matching remote.revision when typing during in-flight initial pull against empty remote draft', async () => {
    const res = await runInFlightInitialPullEdit({ text: '', revision: 3 });
    expect(res.text).toBe('fix auth race');
    expect(res.server.getConflicts()).toBe(0);
    expect(res.conflict).toBeNull();
    expect(res.status).toBe('synced');
    expect(res.server.calls).toEqual([
      { action: 'draft' },
      { action: 'save_draft', text: 'fix auth race', revision: 3 },
    ]);
    expect(res.server.getDraft()).toEqual({ revision: 4, text: 'fix auth race' });
    expect(res.persisted).toEqual({ revision: 4, dirty: false });
  });

  it('preserves conflict when typing during in-flight initial pull against diverging non-empty remote draft', async () => {
    const res = await runInFlightInitialPullEdit({ text: 'from phone', revision: 3 });
    expect(res.text).toBe('fix auth race');
    expect(res.server.getConflicts()).toBe(1);
    expect(res.conflict).toEqual({ text: 'from phone', revision: 3 });
    expect(res.status).toBe('conflict');
    expect(res.server.calls).toEqual([
      { action: 'draft' },
      { action: 'save_draft', text: 'fix auth race', revision: 0 },
    ]);
    expect(res.server.getDraft()).toEqual({ text: 'from phone', revision: 3 });
  });
});
