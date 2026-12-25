/**
 * Behavioral regression tests for remote draft scope resolution, composer focus sync deferral,
 * background queued-prompt dirty marking, and optimistic retry staged attachment cleanup.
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
};

let activeHarness: HookHarness | null = null;
let idSeq = 0;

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

function flushEffects(h: HookHarness): void {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = h.effects[item.index];
    if (prev?.cleanup) prev.cleanup();
    const cleanup = item.create();
    h.effects[item.index] = { deps: item.deps, cleanup };
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (eff?.cleanup) eff.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

function renderWithHarness<P>(h: HookHarness, fn: (props: P) => ReactElement, props: P): ReactElement {
  activeHarness = h;
  h.cursor = 0;
  try {
    const tree = fn(props);
    flushEffects(h);
    return tree;
  } finally {
    activeHarness = null;
  }
}

function findElement(node: ReactNode, pred: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, pred);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props && pred(el)) return el;
  const children = el.props?.children as ReactNode;
  return children ? findElement(children, pred) : null;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => `test_id_${++idSeq}`,
    useContext<T>(ctx: { _currentValue?: T }) {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue as T;
    },
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = h.states[idx] as T;
        h.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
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
      if (!h) return actual.useCallback(fn, deps);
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
    useSyncExternalStore<T>(_sub: (cb: () => void) => () => void, getSnap: () => T) {
      return getSnap();
    },
  };
});

import { AgentHubComposer, type AgentHubComposerProps } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import { AgentHubMainStage, type AgentHubMainStageProps } from '../src/components/AgentHubMainStage';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/agentHubDiff';
import { mergeOptimisticTranscript, type OptimisticRemoteAttachment } from '../src/state/agentHubFsm';
import {
  buildDraftStorageKey,
  buildSessionDraftScopeKey,
  createSharedDraftSync,
  resetDraftEndpointCapabilities,
  type DraftScopeIdentity,
} from '../src/state/useSharedDraft';
import { remoteQueuePath } from '../src/state/useRemotePromptQueue';
import {
  readSessionDraft,
  resetSessionDraftCacheForTest,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';

const StageFn = (AgentHubMainStage as unknown as { type: (p: AgentHubMainStageProps) => ReactElement }).type;
const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;
const ComposerFn = (AgentHubComposer as unknown as { type: (p: AgentHubComposerProps) => ReactElement }).type;

function makeSession(hubSessionId = 'hub_1'): RemoteSessionInfo {
  return {
    runnerId: 'pc',
    hubSessionId,
    hostGeneration: 'gen_1',
    controlConnected: true,
    agent: 'codex',
    online: true,
    executionState: 'idle',
    title: hubSessionId,
  } as RemoteSessionInfo;
}

describe('remote draft scope resolution, focus sync deferral, queue dirty flag, and retry attachments', () => {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origDocument = (globalThis as { document?: unknown }).document;
  let store: Map<string, string>;
  let setItemSpy: ReturnType<typeof vi.fn>;
  let docStub: { hidden: boolean; activeElement: unknown; addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.useFakeTimers();
    resetSessionDraftCacheForTest();
    resetDraftEndpointCapabilities();
    store = new Map<string, string>();
    setItemSpy = vi.fn((k: string, v: string) => { store.set(k, v); });
    docStub = {
      hidden: false,
      activeElement: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        get length() { return store.size; },
        key: (i: number) => Array.from(store.keys())[i] ?? null,
        getItem: (k: string) => store.get(k) ?? null,
        setItem: setItemSpy,
        removeItem: (k: string) => { store.delete(k); },
        clear: () => { store.clear(); },
      },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: new URL('http://localhost/'),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    (globalThis as { document?: unknown }).document = docStub;
  });

  afterEach(() => {
    vi.useRealTimers();
    resetSessionDraftCacheForTest();
    resetDraftEndpointCapabilities();
    (globalThis as { window?: unknown }).window = origWindow;
    (globalThis as { document?: unknown }).document = origDocument;
  });

  function makeHub(
    session: RemoteSessionInfo,
    draftScope: DraftScopeIdentity,
    overrides: Partial<AgentHubGlobalStore> = {},
  ): AgentHubGlobalStore {
    return {
      endpointKey: '0',
      draftScope,
      browserOnline: true,
      cmdBusy: false,
      startingTurn: false,
      loadingHistory: false,
      controlPhase: 'controlled',
      hasPendingOptimisticPrompt: false,
      activeRunner: {
        id: 'pc', online: true, hostGeneration: 'gen_1', workspaces: [], workspaceLabels: {}, remoteFsSupported: false, candidates: [],
      },
      runners: [{
        id: 'pc', online: true, hostGeneration: 'gen_1', workspaces: [], workspaceLabels: {}, remoteFsSupported: false, candidates: [],
      }],
      sessions: [session],
      activeItems: [],
      activePendingApprovals: [],
      activePendingQuestions: [],
      resolvingIds: new Set<string>(),
      queue: { items: [], busy: false, attachments: [], setAttachments: vi.fn(), enqueue: vi.fn(), remove: vi.fn(), steer: vi.fn() },
      retryOptimisticPrompt: vi.fn(async () => true),
      dismissOptimisticPrompt: vi.fn(),
      sendOptimisticPrompt: vi.fn(async () => true),
      sendSessionCommand: vi.fn(async () => true),
      acquireControl: vi.fn(async () => true),
      releaseControl: vi.fn(async () => true),
      answerQuestion: vi.fn(async () => true),
      pushToast: vi.fn(),
      ...overrides,
    } as unknown as AgentHubGlobalStore;
  }

  it('remounts AgentHubComposerDock on anonymous-to-authenticated draftScope resolution without wiping saved draft', () => {
    const session = makeSession('hub_cold');
    const anonScope: DraftScopeIdentity = { endpoint: 'https://hub.example', account: undefined, explicitAccount: false };
    const authScope: DraftScopeIdentity = { endpoint: 'https://hub.example', account: 'acct_hash_1', explicitAccount: true };
    const authDraftKey = buildSessionDraftScopeKey(session, authScope);
    writeSessionDraft(authDraftKey, 'my saved authenticated draft');
    setItemSpy.mockClear();

    const stageHarness = createHarness();
    let dockHarness = createHarness();

    // 1. Pre-bootstrap render (endpointKey = '0', anonymous scope)
    const stage1 = renderWithHarness(stageHarness, StageFn, {
      agentHub: makeHub(session, anonScope),
      session,
      isMobile: false,
    });
    const dockEl1 = findElement(stage1, (el) => el.type === AgentHubComposerDock)!;
    const dock1Tree = renderWithHarness(dockHarness, DockFn, dockEl1.props as unknown as AgentHubComposerDockProps);
    const composer1 = findElement(dock1Tree, (el) => el.type === AgentHubComposer)!;
    expect(composer1.props.promptDraft).toBe('');

    // 2. Auth resolves while endpointKey stays '0' (stream not torn down)
    const stage2 = renderWithHarness(stageHarness, StageFn, {
      agentHub: makeHub(session, authScope),
      session,
      isMobile: false,
    });
    const dockEl2 = findElement(stage2, (el) => el.type === AgentHubComposerDock)!;

    // React key MUST change when draftScopeKey changes so React remounts AgentHubComposerDock
    expect(dockEl2.key).not.toBe(dockEl1.key);
    if (dockEl2.key !== dockEl1.key) {
      unmountHarness(dockHarness);
      dockHarness = createHarness();
    }
    const dock2Tree = renderWithHarness(dockHarness, DockFn, dockEl2.props as unknown as AgentHubComposerDockProps);
    const composer2 = findElement(dock2Tree, (el) => el.type === AgentHubComposer)!;

    // Advance past 180 ms debounce: authenticated draft must be hydrated and never overwritten
    vi.advanceTimersByTime(250);
    expect(composer2.props.promptDraft).toBe('my saved authenticated draft');
    expect(readSessionDraft(authDraftKey)).toBe('my saved authenticated draft');
    expect(setItemSpy).not.toHaveBeenCalled();

    unmountHarness(dockHarness);
    unmountHarness(stageHarness);
  });

  it('defers remote draft pulls while textarea is focused with collapsed caret and pulls immediately when blurred with selection', async () => {
    const session = makeSession('hub_focus');
    const isInputActiveRef: { current: () => boolean } = { current: () => false };
    const composerHarness = createHarness();

    const tree = renderWithHarness(composerHarness, ComposerFn, {
      session,
      stageVisible: true,
      runnerLabel: 'pc',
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
      canSteer: false,
      queueLength: 0,
      sendingQueued: false,
      queueMutating: false,
      queueIndex: 0,
      onQueueIndexChange: vi.fn(),
      promptDraft: 'hello world',
      queuedPrompt: '',
      queuedAttachmentCount: 0,
      attachments: [],
      setAttachments: vi.fn(),
      onPromptDraftChange: vi.fn(),
      onSubmitPrompt: vi.fn(async () => {}),
      onInterrupt: vi.fn(),
      onRetryQueued: vi.fn(),
      onFlushQueuedNow: vi.fn(),
      onEditQueued: vi.fn(),
      onCancelQueued: vi.fn(),
      isInputActiveRef,
    });

    const textareaEl = findElement(tree, (el) => el.type === 'textarea')!;
    const textareaRefObj = textareaEl.props.ref as { current: unknown } | null;
    expect(textareaRefObj).toBeTruthy();

    // Simulate mounted textarea with collapsed caret while focused
    const fakeTextarea = { selectionStart: 5, selectionEnd: 5 };
    textareaRefObj!.current = fakeTextarea;
    docStub.activeElement = fakeTextarea;
    expect(isInputActiveRef.current()).toBe(true);

    // Wire into createSharedDraftSync with prior clean sync at rev 1: focused collapsed caret must defer remote pull
    const storageKey = buildDraftStorageKey(remoteQueuePath(session), { endpoint: 'https://hub.example', account: 'a' });
    store.set(storageKey, JSON.stringify({ revision: 1, dirty: false }));
    let localText = 'hello world';
    const requestFn = vi.fn(async () => ({ revision: 2, text: 'remote update' }));
    const engine = createSharedDraftSync({
      path: remoteQueuePath(session),
      storageKey,
      endpoint: 'https://hub.example',
      getText: () => localText,
      setText: (v) => { localText = v; },
      isInputActive: () => isInputActiveRef.current(),
      onConflict: vi.fn(),
      onStatus: vi.fn(),
      requestFn,
    });
    engine.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(localText).toBe('hello world');
    expect(requestFn).toHaveBeenCalledTimes(1);

    // Blur textarea while retaining a non-empty text selection: must NOT return active and must pull on next reconcile
    fakeTextarea.selectionStart = 0;
    fakeTextarea.selectionEnd = 5;
    docStub.activeElement = null;
    expect(isInputActiveRef.current()).toBe(false);

    vi.advanceTimersByTime(650);
    await Promise.resolve();
    await Promise.resolve();
    expect(localText).toBe('remote update');
    expect(requestFn).toHaveBeenCalledTimes(2);

    engine.stop();
    unmountHarness(composerHarness);
  });

  it('marks osmat.draft-sync:* dirty on background queued-prompt restore so returning does not wipe restored text', async () => {
    const sessionA = makeSession('hub_bg_a');
    const scope: DraftScopeIdentity = { endpoint: 'https://hub.example', account: 'acct_bg', explicitAccount: true };
    const scopeKeyA = buildSessionDraftScopeKey(sessionA, scope);
    const syncKeyA = buildDraftStorageKey(remoteQueuePath(sessionA), scope);
    // Simulate previously synced clean empty draft at revision 3
    store.set(syncKeyA, JSON.stringify({ revision: 3, dirty: false }));

    let resolveRemove!: (ok: boolean) => void;
    const removePromise = new Promise<boolean>((resolve) => { resolveRemove = resolve; });
    const hub = makeHub(sessionA, scope, {
      queue: {
        items: [{ id: 'q1', state: 'waiting', command: { text: 'recovered queued prompt' } }],
        busy: false,
        attachments: [],
        setAttachments: vi.fn(),
        enqueue: vi.fn(),
        remove: vi.fn(() => removePromise),
        steer: vi.fn(),
      } as unknown as AgentHubGlobalStore['queue'],
    });

    const dockHarness = createHarness();
    const dockTree = renderWithHarness(dockHarness, DockFn, {
      agentHub: hub,
      session: sessionA,
      sessionScopeKey: scopeKeyA,
      draftScope: scope,
      runnerLabel: 'pc',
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
      canSteer: false,
      syncDrafts: false,
      onDispatchPayload: vi.fn(async () => true),
    });
    const composer = findElement(dockTree, (el) => el.type === AgentHubComposer)!;
    const editPromise = (composer.props.onEditQueued as () => Promise<void>)();

    // User switches away before queue.remove resolves
    unmountHarness(dockHarness);
    resolveRemove(true);
    await editPromise;

    expect(readSessionDraft(scopeKeyA)).toBe('recovered queued prompt');
    expect(JSON.parse(store.get(syncKeyA)!)).toEqual({ revision: 3, dirty: true });

    // Returning to sessionA with sync enabled pushes local text instead of pulling empty remote draft
    let localText = readSessionDraft(scopeKeyA);
    const requestFn = vi.fn(async (_p: string, body: object) => {
      const b = body as { action: string; text?: string; revision?: number };
      if (b.action === 'save_draft') return { revision: (b.revision ?? 0) + 1, text: b.text ?? '' };
      return { revision: 3, text: '' };
    });
    const engine = createSharedDraftSync({
      path: remoteQueuePath(sessionA),
      storageKey: syncKeyA,
      endpoint: 'https://hub.example',
      getText: () => localText,
      setText: (v) => { localText = v; },
      onConflict: vi.fn(),
      onStatus: vi.fn(),
      requestFn,
    });
    engine.start();
    await Promise.resolve();
    await Promise.resolve();

    expect(localText).toBe('recovered queued prompt');
    expect(requestFn).toHaveBeenCalledWith(
      remoteQueuePath(sessionA),
      expect.objectContaining({ action: 'save_draft', text: 'recovered queued prompt', revision: 3 }),
    );
    engine.stop();
  });

  it('clears matching staged attachments and matching text on optimistic retry acceptance while preserving newly added attachments', async () => {
    const session = makeSession('hub_retry_att');
    const scope: DraftScopeIdentity = { endpoint: 'https://hub.example', account: 'acct_att', explicitAccount: true };
    const scopeKey = buildSessionDraftScopeKey(session, scope);
    const att1: OptimisticRemoteAttachment = { name: 'report.txt', media_type: 'text/plain', encoding: 'utf8', data: 'abc' };
    const att2: OptimisticRemoteAttachment = { name: 'extra.png', media_type: 'image/png', encoding: 'base64', data: 'iVBORw0=' };
    writeSessionDraft(scopeKey, 'please inspect');

    let stagedAttachments: OptimisticRemoteAttachment[] = [att1, att2];
    const setAttachments = vi.fn((updater: OptimisticRemoteAttachment[] | ((prev: OptimisticRemoteAttachment[]) => OptimisticRemoteAttachment[])) => {
      stagedAttachments = typeof updater === 'function' ? updater(stagedAttachments) : updater;
    });

    const mergedItems = mergeOptimisticTranscript([], [{
      id: 'opt_att_1',
      runnerId: session.runnerId,
      hubSessionId: session.hubSessionId,
      text: 'please inspect',
      rawText: 'please inspect',
      createdAt: Date.now(),
      status: 'failed',
      attachments: [att1],
    }], session.runnerId, session.hubSessionId);

    const hub = makeHub(session, scope, {
      activeItems: mergedItems,
      queue: {
        items: [],
        busy: false,
        attachments: stagedAttachments,
        setAttachments,
        enqueue: vi.fn(),
        remove: vi.fn(),
        steer: vi.fn(),
      } as unknown as AgentHubGlobalStore['queue'],
      retryOptimisticPrompt: vi.fn(async () => true),
    });

    const stageHarness = createHarness();
    const dockHarness = createHarness();
    const stageTree = renderWithHarness(stageHarness, StageFn, { agentHub: hub, session, isMobile: false });
    const dockEl = findElement(stageTree, (el) => el.type === AgentHubComposerDock)!;
    renderWithHarness(dockHarness, DockFn, dockEl.props as unknown as AgentHubComposerDockProps);

    const cardEl = findElement(stageTree, (el) => typeof el.props.onRetryOptimistic === 'function')!;
    (cardEl.props.onRetryOptimistic as (id: string) => void)('opt_att_1');
    await Promise.resolve();
    await Promise.resolve();

    const updatedDock = renderWithHarness(dockHarness, DockFn, dockEl.props as unknown as AgentHubComposerDockProps);
    const composer = findElement(updatedDock, (el) => el.type === AgentHubComposer)!;
    expect(composer.props.promptDraft).toBe('');
    expect(readSessionDraft(scopeKey)).toBe('');
    expect(stagedAttachments).toEqual([att2]);

    unmountHarness(dockHarness);
    unmountHarness(stageHarness);
  });
});
