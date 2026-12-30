/**
 * Behavioral regression tests for:
 * 1. Shared draft revision fast-forward when typing during an in-flight GET with identical remote text
 * 2. Real conflict preservation when remote text diverges & cross-tab dirty ownership protection
 * 3. Failed remote prompt retry draft + quote clearing (quoted prompts, slash-expanded prompts, newer edits/quotes preserved)
 * 4. Committed receipt status alignment across remoteFollowUps & agentHubFsm
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { hookHarness, sharedDraftClearSpy } = vi.hoisted(() => ({
  hookHarness: {
    current: null as null | {
      states: unknown[];
      refs: Array<{ current: unknown }>;
      effects: Array<{ deps?: unknown[]; cb: () => void | (() => void); cleanup?: () => void }>;
      cursor: number;
      effectCursor: number;
    },
  },
  sharedDraftClearSpy: vi.fn(),
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = hookHarness.current;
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
      const h = hookHarness.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      const h = hookHarness.current;
      if (!h) return actual.useCallback(fn, []);
      h.cursor++;
      return fn;
    },
    useMemo<T>(factory: () => T) {
      const h = hookHarness.current;
      if (!h) return actual.useMemo(factory, []);
      h.cursor++;
      return factory();
    },
    useEffect(cb: () => void | (() => void), deps?: unknown[]) {
      const h = hookHarness.current;
      if (!h) return actual.useEffect(cb, deps);
      const idx = h.effectCursor++;
      const prev = h.effects[idx];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { deps, cb };
      }
    },
    useId() {
      const h = hookHarness.current;
      if (!h) return actual.useId();
      return `:h${h.cursor++}:`;
    },
  };
});

vi.mock('../src/state/productCommandsApi', () => ({
  useSlashCommands: () => [],
}));

vi.mock('../src/state/promptSnippetsStore', () => ({
  usePromptSnippets: () => [],
}));

vi.mock('../src/state/useSharedDraft', async () => {
  const actual = await vi.importActual<typeof import('../src/state/useSharedDraft')>('../src/state/useSharedDraft');
  return {
    ...actual,
    useSharedDraft: () => ({
      status: 'idle' as const,
      conflict: null,
      clear: sharedDraftClearSpy,
      flushClear: vi.fn(),
      restoreLocal: vi.fn(),
      keepLocal: vi.fn(),
      useRemote: vi.fn(),
      retry: vi.fn(),
    }),
  };
});

import type { RemoteCommandRecord } from '@xiaoran7/agenthub-remote-core/fold';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { formatQuotedPrompt } from '../src/lib/composerSubmitPreflight';
import {
  acceptedTurnPrompt,
  commandsForTranscript,
  isCommittedRemoteReceiptStatus,
  replayUserSlots,
} from '../src/lib/remoteFollowUps';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import {
  matchRetryDraftClear,
  rebindPendingRemoteSubmitDraft,
  recordFailedRemoteSubmitDraft,
} from '../src/lib/remoteComposerDraftHandoff';
import {
  mergeOptimisticTranscript,
  type OptimisticRemoteAttachment,
  type OptimisticRemotePrompt,
} from '../src/state/agentHubFsm';
import {
  buildDraftStorageKey,
  buildSessionDraftScopeKey,
  createSharedDraftSync,
  type SharedDraftSnapshot,
  type SharedDraftStatus,
} from '../src/state/useSharedDraft';
import { readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';
import { AgentHubComposer, type AgentHubComposerSubmitPayload } from '../src/components/AgentHubComposer';
import { ComposerQuotesTray } from '../src/components/ComposerAuxiliaryBars';
import {
  AgentHubComposerDock,
  readRemoteSessionQuotes,
  writeRemoteSessionQuotes,
  type AgentHubComposerDockProps,
  type ComposerDraftHandoff,
} from '../src/components/AgentHubComposerDock';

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
      raw: data,
    };
  };
  const localStorage = storage();
  const sessionStorage = storage();
  const noop = () => {};
  vi.stubGlobal('document', {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: noop,
    removeEventListener: noop,
  });
  vi.stubGlobal('window', {
    localStorage,
    sessionStorage,
    location: new URL('http://localhost/'),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
  return { localStorage, sessionStorage };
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

function createDockHarness() {
  const h = {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as Array<{ deps?: unknown[]; cb: () => void | (() => void); cleanup?: () => void }>,
    cursor: 0,
    effectCursor: 0,
  };
  const render = (props: AgentHubComposerDockProps) => {
    h.cursor = 0;
    h.effectCursor = 0;
    hookHarness.current = h;
    const tree = DockFn(props);
    hookHarness.current = null;
    for (const eff of h.effects) {
      if (!eff.cleanup) {
        const ret = eff.cb();
        eff.cleanup = typeof ret === 'function' ? ret : () => {};
      }
    }
    let composerProps: Record<string, unknown> | null = null;
    let quotesTrayProps: Record<string, unknown> | null = null;
    walk(tree, (el) => {
      if (el.type === AgentHubComposer) composerProps = el.props;
      if (el.type === ComposerQuotesTray) quotesTrayProps = el.props;
    });
    return { composerProps, quotesTrayProps };
  };
  const unmount = () => {
    for (const eff of h.effects) eff.cleanup?.();
    h.effects.length = 0;
  };
  return { render, unmount };
}

function makeDockProps(
  session: RemoteSessionInfo,
  handoffRef: { current: ComposerDraftHandoff | null },
  onDispatchPayload: AgentHubComposerDockProps['onDispatchPayload'],
): AgentHubComposerDockProps {
  const scopeKey = buildSessionDraftScopeKey(session);
  return {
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
    } as unknown as AgentHubComposerDockProps['queue'],
    session,
    sessionScopeKey: scopeKey,
    draftHandoffRef: handoffRef,
    runnerLabel: 'Demo PC',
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
    syncDrafts: true,
    onDispatchPayload,
  };
}

afterEach(() => {
  hookHarness.current = null;
  sharedDraftClearSpy.mockReset();
  clearPlatformTenantCaches();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useSharedDraft identical-text revision fast-forward', () => {
  it('fast-forwards non-zero cached clean revision during in-flight GET when remote text matches initial', async () => {
    vi.useFakeTimers();
    const { localStorage } = installFakeDom();
    const path = '/sessions/pc/hub-ff/queue';
    const scope = { endpoint: 'https://hub.example', account: 'acct_ff' };
    const storageKey = buildDraftStorageKey(path, scope);
    localStorage.setItem(storageKey, JSON.stringify({ revision: 1, dirty: false }));

    let draftText = '';
    const statuses: SharedDraftStatus[] = [];
    const conflicts: Array<SharedDraftSnapshot | null> = [];
    const initialGet = createDeferred<SharedDraftSnapshot>();
    const saveCalls: Array<{ text: string; revision: number }> = [];

    const request = vi.fn(async (_reqPath: string, body: Record<string, unknown>) => {
      if (body.action === 'draft') return initialGet.promise;
      saveCalls.push({ text: String(body.text), revision: Number(body.revision) });
      return { text: String(body.text), revision: Number(body.revision) + 1 };
    });

    const controller = createSharedDraftSync({
      path,
      storageKey,
      endpoint: scope.endpoint,
      getText: () => draftText,
      setText: (next) => { draftText = next; },
      onConflict: (next) => { conflicts.push(next); },
      onStatus: (status) => { statuses.push(status); },
      requestFn: request as never,
      debounceMs: 10,
      pollIntervalMs: 60_000,
    });

    controller.start();
    // User types while initial GET is still in flight
    draftText = 'hello from browser';
    controller.notifyLocalChange(false);

    // Remote returns identical empty text at revision 3
    initialGet.resolve({ text: '', revision: 3 });
    await vi.advanceTimersByTimeAsync(25);

    expect(saveCalls).toEqual([{ text: 'hello from browser', revision: 3 }]);
    expect(statuses.at(-1)).toBe('synced');
    expect(conflicts.filter(Boolean)).toEqual([]);
    controller.stop();
  });

  it('still raises a real conflict when remote text diverges from initial during in-flight GET', async () => {
    vi.useFakeTimers();
    const { localStorage } = installFakeDom();
    const path = '/sessions/pc/hub-conflict/queue';
    const scope = { endpoint: 'https://hub.example', account: 'acct_conflict' };
    const storageKey = buildDraftStorageKey(path, scope);
    localStorage.setItem(storageKey, JSON.stringify({ revision: 1, dirty: false }));

    let draftText = '';
    const statuses: SharedDraftStatus[] = [];
    const conflicts: Array<SharedDraftSnapshot | null> = [];
    const initialGet = createDeferred<SharedDraftSnapshot>();
    const saveCalls: Array<{ text: string; revision: number }> = [];

    const request = vi.fn(async (_reqPath: string, body: Record<string, unknown>) => {
      if (body.action === 'draft') return initialGet.promise;
      saveCalls.push({ text: String(body.text), revision: Number(body.revision) });
      // Server rejects stale revision 1 with remote draft snapshot
      const err = Object.assign(new Error('conflict'), {
        status: 409,
        data: { error: 'draft_conflict', draft: { text: 'edited on phone', revision: 3 } },
      });
      throw err;
    });

    const controller = createSharedDraftSync({
      path,
      storageKey,
      endpoint: scope.endpoint,
      getText: () => draftText,
      setText: (next) => { draftText = next; },
      onConflict: (next) => { conflicts.push(next); },
      onStatus: (status) => { statuses.push(status); },
      requestFn: request as never,
      debounceMs: 10,
      pollIntervalMs: 60_000,
    });

    controller.start();
    draftText = 'edited on desktop';
    controller.notifyLocalChange(false);

    initialGet.resolve({ text: 'edited on phone', revision: 3 });
    await vi.advanceTimersByTimeAsync(25);

    expect(saveCalls).toEqual([{ text: 'edited on desktop', revision: 1 }]);
    expect(statuses.at(-1)).toBe('conflict');
    expect(conflicts.at(-1)).toEqual({ text: 'edited on phone', revision: 3 });
    controller.stop();
  });

  it('preserves isOtherTabDirty protection so a background tab never overwrites another tab dirty revision', async () => {
    vi.useFakeTimers();
    const { localStorage } = installFakeDom();
    const path = '/sessions/pc/hub-other-tab/queue';
    const scope = { endpoint: 'https://hub.example', account: 'acct_tab' };
    const storageKey = buildDraftStorageKey(path, scope);
    localStorage.setItem(storageKey, JSON.stringify({ revision: 1, dirty: false }));

    let draftText = '';
    const initialGet = createDeferred<SharedDraftSnapshot>();
    const request = vi.fn(async (_reqPath: string, body: Record<string, unknown>) => {
      if (body.action === 'draft') return initialGet.promise;
      return { text: String(body.text), revision: Number(body.revision) + 1 };
    });

    const controller = createSharedDraftSync({
      path,
      storageKey,
      endpoint: scope.endpoint,
      getText: () => draftText,
      setText: (next) => { draftText = next; },
      onConflict: () => {},
      onStatus: () => {},
      requestFn: request as never,
      debounceMs: 1000,
      pollIntervalMs: 60_000,
    });

    controller.start();
    // Simulate another tab writing dirty ownership into storage while this tab's GET is in flight
    const otherTabEntry = { revision: 1, dirty: true, ownerTabId: 'other-tab-id', textHash: 'abc123' };
    localStorage.setItem(storageKey, JSON.stringify(otherTabEntry));
    draftText = 'local change';

    initialGet.resolve({ text: '', revision: 3 });
    await Promise.resolve();
    await Promise.resolve();

    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(otherTabEntry);
    controller.stop();
  });
});

describe('AgentHubComposerDock retry draft & quote clearing', () => {
  it('clears matching raw draft and submitted quotes on retry acceptance for quoted prompts', async () => {
    installFakeDom();
    const session = makeRemoteSession();
    const scopeKey = buildSessionDraftScopeKey(session);
    writeSessionDraft(scopeKey, '请核对这段改动');
    writeRemoteSessionQuotes(scopeKey, [{ id: 'q-1', label: 'src/a.ts', text: 'return true;' }]);

    const handoffRef: { current: ComposerDraftHandoff | null } = { current: null };
    const dispatched: AgentHubComposerSubmitPayload[] = [];
    const onDispatchPayload = vi.fn(async (payload: AgentHubComposerSubmitPayload) => {
      dispatched.push(payload);
      return 'failed_optimistic' as const;
    });

    const harness = createDockHarness();
    const props = makeDockProps(session, handoffRef, onDispatchPayload);
    const { composerProps } = harness.render(props);

    const onSubmitPrompt = composerProps!.onSubmitPrompt as (p: AgentHubComposerSubmitPayload) => Promise<void>;
    await onSubmitPrompt({ prompt: '请核对这段改动' });

    expect(dispatched).toHaveLength(1);
    const mergedPrompt = dispatched[0]!.prompt;
    expect(mergedPrompt).toBe(formatQuotedPrompt('请核对这段改动', [{ id: 'q-1', label: 'src/a.ts', text: 'return true;' }]));
    // Failed submit leaves draft and quote intact
    expect(readRemoteSessionQuotes(scopeKey)).toHaveLength(1);

    // Retry accepted -> handleRetryOptimistic invokes clearIfMatches with mergedPrompt
    handoffRef.current!.clearIfMatches!(mergedPrompt, scopeKey);
    const after = harness.render(props);

    expect(after.composerProps!.promptDraft).toBe('');
    expect(readSessionDraft(scopeKey)).toBe('');
    expect(readRemoteSessionQuotes(scopeKey)).toEqual([]);
    expect(sharedDraftClearSpy).toHaveBeenCalledTimes(1);
    harness.unmount();
  });

  it('clears raw slash-command draft on retry acceptance when payload was expanded', async () => {
    installFakeDom();
    const session = makeRemoteSession({ hubSessionId: 'hub_slash' });
    const scopeKey = buildSessionDraftScopeKey(session);
    writeSessionDraft(scopeKey, '/review src/auth.ts');

    const handoffRef: { current: ComposerDraftHandoff | null } = { current: null };
    const onDispatchPayload = vi.fn(async () => 'failed_optimistic' as const);
    const harness = createDockHarness();
    const props = makeDockProps(session, handoffRef, onDispatchPayload);
    const { composerProps } = harness.render(props);

    const expanded = 'Review src/auth.ts for security regressions and edge cases.';
    const onSubmitPrompt = composerProps!.onSubmitPrompt as (
      p: AgentHubComposerSubmitPayload,
      shouldQueue?: boolean,
      wasSlash?: boolean,
    ) => Promise<void>;
    await onSubmitPrompt({ prompt: expanded }, true, true);

    handoffRef.current!.clearIfMatches!(expanded, scopeKey);
    const after = harness.render(props);

    expect(after.composerProps!.promptDraft).toBe('');
    expect(readSessionDraft(scopeKey)).toBe('');
    expect(sharedDraftClearSpy).toHaveBeenCalledTimes(1);
    harness.unmount();
  });

  it('preserves newer draft edits and newly added quotes when retrying an earlier failed prompt', async () => {
    installFakeDom();
    const session = makeRemoteSession({ hubSessionId: 'hub_preserve' });
    const scopeKey = buildSessionDraftScopeKey(session);
    writeSessionDraft(scopeKey, 'old prompt');
    writeRemoteSessionQuotes(scopeKey, [{ id: 'q-old', label: 'old.ts', text: 'old snippet' }]);

    const handoffRef: { current: ComposerDraftHandoff | null } = { current: null };
    const dispatched: AgentHubComposerSubmitPayload[] = [];
    const onDispatchPayload = vi.fn(async (payload: AgentHubComposerSubmitPayload) => {
      dispatched.push(payload);
      return 'failed_optimistic' as const;
    });

    const harness = createDockHarness();
    const props = makeDockProps(session, handoffRef, onDispatchPayload);
    const { composerProps } = harness.render(props);

    const onSubmitPrompt = composerProps!.onSubmitPrompt as (p: AgentHubComposerSubmitPayload) => Promise<void>;
    await onSubmitPrompt({ prompt: 'old prompt' });

    // User edits the composer to new text and stages a new quote after the failed send
    const onPromptDraftChange = composerProps!.onPromptDraftChange as (next: string) => void;
    onPromptDraftChange('brand new draft');
    writeSessionDraft(scopeKey, 'brand new draft');
    handoffRef.current!.addQuote!('new.ts', 'new snippet');
    harness.render(props);

    // Retry of the old failed prompt succeeds
    handoffRef.current!.clearIfMatches!(dispatched[0]!.prompt, scopeKey);
    const after = harness.render(props);

    expect(after.composerProps!.promptDraft).toBe('brand new draft');
    expect(readSessionDraft(scopeKey)).toBe('brand new draft');
    expect(readRemoteSessionQuotes(scopeKey).map((q) => q.text)).toEqual(['new snippet']);
    expect(sharedDraftClearSpy).not.toHaveBeenCalled();
    harness.unmount();
  });

  it('keeps distinct failed attempts with identical formatted text isolated by attemptId, quote IDs, and attachments', () => {
    const scopeKey = 'remote::dev_1::hub_dup';
    const quoteA = { id: 'quote-A', label: 'note.md', text: 'same snippet' };
    const quoteB = { id: 'quote-B', label: 'note.md', text: 'same snippet' };
    const attA: OptimisticRemoteAttachment = {
      name: 'a.png', media_type: 'image/png', encoding: 'base64', data: 'QUFB',
    };
    const attB: OptimisticRemoteAttachment = {
      name: 'b.png', media_type: 'image/png', encoding: 'base64', data: 'QkJC',
    };
    const formatted = formatQuotedPrompt('summarize', [quoteA]);
    expect(formatQuotedPrompt('summarize', [quoteB])).toBe(formatted);

    // 1. Exact attemptId binding (with rebind on retry-failure)
    recordFailedRemoteSubmitDraft(scopeKey, formatted, 'summarize', [quoteA], {
      attemptId: 'opt_A', attachments: [attA],
    });
    recordFailedRemoteSubmitDraft(scopeKey, formatted, 'summarize', [quoteB], {
      attemptId: 'opt_B', attachments: [attB],
    });
    rebindPendingRemoteSubmitDraft('opt_A', 'opt_A2');

    const retryOldA = matchRetryDraftClear(scopeKey, formatted, 'summarize', [quoteB], {
      attemptId: 'opt_A2', submittedAttachments: [attA], currentAttachments: [attB],
    });
    expect(retryOldA).toEqual({ clearDraft: false, matchedRawDraft: null, quoteIdsToRemove: [] });

    const retryB = matchRetryDraftClear(scopeKey, formatted, 'summarize', [quoteB], {
      attemptId: 'opt_B', submittedAttachments: [attB], currentAttachments: [attB],
    });
    expect(retryB).toEqual({
      clearDraft: true, matchedRawDraft: 'summarize', quoteIdsToRemove: ['quote-B'],
    });

    // 2. Without attemptId: disambiguate by attachment identity, never overwrite A with B
    recordFailedRemoteSubmitDraft(scopeKey, formatted, 'summarize', [quoteA], { attachments: [attA] });
    recordFailedRemoteSubmitDraft(scopeKey, formatted, 'summarize', [quoteB], { attachments: [attB] });

    const retryANoId = matchRetryDraftClear(scopeKey, formatted, 'summarize', [quoteB], {
      submittedAttachments: [attA], currentAttachments: [attB],
    });
    expect(retryANoId).toEqual({ clearDraft: false, matchedRawDraft: null, quoteIdsToRemove: [] });

    const retryBNoId = matchRetryDraftClear(scopeKey, formatted, 'summarize', [quoteB], {
      submittedAttachments: [attB], currentAttachments: [attB],
    });
    expect(retryBNoId).toEqual({
      clearDraft: true, matchedRawDraft: 'summarize', quoteIdsToRemove: ['quote-B'],
    });

    // 3. Ambiguous double failure (same formatted text, different quote IDs, no attemptId/attachments) -> do not clear
    recordFailedRemoteSubmitDraft(scopeKey, formatted, 'summarize', [quoteA]);
    recordFailedRemoteSubmitDraft(scopeKey, formatted, 'summarize', [quoteB]);
    const ambiguous = matchRetryDraftClear(scopeKey, formatted, 'summarize', [quoteB]);
    expect(ambiguous).toEqual({ clearDraft: false, matchedRawDraft: null, quoteIdsToRemove: [] });
  });

  it('preserves newer draft, quote-B, and attachment-B in composer dock when retrying older identical-text failed submit A', async () => {
    installFakeDom();
    const session = makeRemoteSession({ hubSessionId: 'hub_dup_dock' });
    const scopeKey = buildSessionDraftScopeKey(session);
    const quoteA = { id: 'quote-A', label: 'note.md', text: 'same snippet' };
    const attA: OptimisticRemoteAttachment = {
      name: 'a.png', media_type: 'image/png', encoding: 'base64', data: 'QUFB',
    };
    const attB: OptimisticRemoteAttachment = {
      name: 'b.png', media_type: 'image/png', encoding: 'base64', data: 'QkJC',
    };

    writeSessionDraft(scopeKey, 'summarize');
    writeRemoteSessionQuotes(scopeKey, [quoteA]);

    const handoffRef: { current: ComposerDraftHandoff | null } = { current: null };
    const dispatched: AgentHubComposerSubmitPayload[] = [];
    const failedIds = ['opt_A', 'opt_B'];
    const onDispatchPayload = vi.fn(async (payload: AgentHubComposerSubmitPayload) => {
      dispatched.push(payload);
      return { status: 'failed_optimistic' as const, optimisticId: failedIds.shift() };
    });

    const harness = createDockHarness();
    const props = makeDockProps(session, handoffRef, onDispatchPayload);
    let stagedAttachments: OptimisticRemoteAttachment[] = [attA];
    props.queue.attachments = stagedAttachments;
    props.queue.setAttachments = vi.fn((updater) => {
      stagedAttachments = typeof updater === 'function' ? updater(stagedAttachments) : updater;
      props.queue.attachments = stagedAttachments;
    });

    // Attempt A fails
    const first = harness.render(props);
    await (first.composerProps!.onSubmitPrompt as (p: AgentHubComposerSubmitPayload) => Promise<void>)({
      prompt: 'summarize',
      attachments: [attA],
    });

    // Replace quote-A -> new quote-B (same text, different ID) and attA -> attB, then Attempt B fails
    (first.quotesTrayProps!.onRemove as (id: string) => void)('quote-A');
    handoffRef.current!.addQuote!('note.md', 'same snippet');
    const quoteBId = readRemoteSessionQuotes(scopeKey)[0]!.id;
    expect(quoteBId).not.toBe('quote-A');
    stagedAttachments = [attB];
    props.queue.attachments = stagedAttachments;
    const second = harness.render(props);
    await (second.composerProps!.onSubmitPrompt as (p: AgentHubComposerSubmitPayload) => Promise<void>)({
      prompt: 'summarize',
      attachments: [attB],
    });
    expect(dispatched).toHaveLength(2);
    expect(dispatched[0]!.prompt).toBe(dispatched[1]!.prompt);

    // Retry old A -> must NOT clear draft 'summarize', quoteB, or attB
    handoffRef.current!.clearIfMatches!(dispatched[0]!.prompt, scopeKey, [attA], 'opt_A');
    const afterRetryA = harness.render(props);
    expect(afterRetryA.composerProps!.promptDraft).toBe('summarize');
    expect(readSessionDraft(scopeKey)).toBe('summarize');
    expect(readRemoteSessionQuotes(scopeKey).map((q) => q.id)).toEqual([quoteBId]);
    expect(stagedAttachments).toEqual([attB]);
    expect(sharedDraftClearSpy).not.toHaveBeenCalled();

    // Retry B -> clears draft 'summarize', quoteB, and attB
    handoffRef.current!.clearIfMatches!(dispatched[1]!.prompt, scopeKey, [attB], 'opt_B');
    const afterRetryB = harness.render(props);
    expect(afterRetryB.composerProps!.promptDraft).toBe('');
    expect(readSessionDraft(scopeKey)).toBe('');
    expect(readRemoteSessionQuotes(scopeKey)).toEqual([]);
    expect(stagedAttachments).toEqual([]);
    expect(sharedDraftClearSpy).toHaveBeenCalledTimes(1);
    harness.unmount();
  });
});

describe('Committed remote receipt status alignment', () => {
  it('accepts accepted, running, and succeeded receipts across remoteFollowUps and agentHubFsm while rejecting non-committed statuses', () => {
    expect(isCommittedRemoteReceiptStatus('accepted')).toBe(true);
    expect(isCommittedRemoteReceiptStatus('running')).toBe(true);
    expect(isCommittedRemoteReceiptStatus('succeeded')).toBe(true);
    expect(isCommittedRemoteReceiptStatus('  SUCCEEDED ')).toBe(true);
    expect(isCommittedRemoteReceiptStatus('indeterminate')).toBe(false);
    expect(isCommittedRemoteReceiptStatus('failed')).toBe(false);
    expect(isCommittedRemoteReceiptStatus('rejected')).toBe(false);
    expect(isCommittedRemoteReceiptStatus(undefined)).toBe(false);

    const makeCmd = (id: string, status: string, turnId: string, expectedTurnId?: string): RemoteCommandRecord => ({
      command: {
        client_cmd_id: id,
        hub_session_id: 'hub-1',
        host_generation: 'gen-1',
        command: {
          action: 'send_prompt',
          text: `prompt-${id}`,
          ...(expectedTurnId ? { expected_turn_id: expectedTurnId } : {}),
        },
      },
      receipt: {
        status,
        result: { turn: { id: turnId } },
      },
    } as unknown as RemoteCommandRecord);

    const runningCmd = makeCmd('cmd-run', 'running', 'turn-run');
    const succeededCmd = makeCmd('cmd-ok', 'succeeded', 'turn-ok');
    const indeterminateCmd = makeCmd('cmd-ind', 'indeterminate', 'turn-ind');

    expect(acceptedTurnPrompt([runningCmd], 'hub-1', 'turn-run')?.text).toBe('prompt-cmd-run');
    expect(acceptedTurnPrompt([succeededCmd], 'hub-1', 'turn-ok')?.text).toBe('prompt-cmd-ok');
    expect(acceptedTurnPrompt([indeterminateCmd], 'hub-1', 'turn-ind')).toBeUndefined();

    const slotResolver = replayUserSlots([succeededCmd]);
    expect(slotResolver({ id: 'cmd-ok', kind: 'user', text: 'prompt-cmd-ok' }, 'turn-ok', 0, () => true)).toBe(0);
    expect(slotResolver({ id: 'native-ok', kind: 'user', text: 'prompt-cmd-ok' }, 'turn-ok', 1, () => true)).toBe(0);

    const steerSucceeded = makeCmd('cmd-steer', 'succeeded', 'turn-s', 'turn-s');
    const filtered = commandsForTranscript([], [succeededCmd, steerSucceeded]);
    expect(filtered.map((r) => r.command.client_cmd_id)).toEqual(['cmd-ok']);

    const opt: OptimisticRemotePrompt = {
      id: 'opt-run',
      clientCmdId: 'cmd-run',
      runnerId: 'runner-1',
      hubSessionId: 'hub-1',
      text: 'prompt-cmd-run',
      createdAt: 1,
      status: 'sent',
    };
    const canonical = [{ id: 'user:turn-run', kind: 'user' as const, turnId: 'turn-run', text: 'prompt-cmd-run' }];
    const merged = mergeOptimisticTranscript(canonical, [opt], 'runner-1', 'hub-1', [runningCmd]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.optimisticId).toBeUndefined();
  });
});
