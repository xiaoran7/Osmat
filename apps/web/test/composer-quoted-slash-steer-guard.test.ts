/**
 * Behavioral regression tests for unified remote slash steer guard & slash-first quote formatting:
 * - Quoted native slash commands (`/compact`, `/review`) stay queued during active remote turns,
 *   match the composer "Add to queue" UI label, and preserve leading `/` on the wire.
 * - Custom slash commands expanded before submit carry pre-expansion `wasSlashCommand` so
 *   `AgentHubComposerDock` queues them instead of steering.
 * - Keyboard (`Enter`, `Cmd/Ctrl+Enter`) and mobile touch submit all honor the slash steer guard.
 * - Non-slash quoted prompts retain quote-first formatting and steer normally; `/goal` with quotes stays blocked.
 * - `AgentHubQueuedBanner` hides "Send Now" for queued quoted slash commands, and queued retry/flush
 *   honors the unified steer guard for quoted native slash commands and expanded custom commands.
 * Author: Tanner
 */
import { createElement, isValidElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
const customCommandsBox = vi.hoisted(() => ({
  current: [
    {
      id: 'deploy-check',
      name: 'deploy-check',
      description: 'Run deploy check',
      body: 'Verify release checklist for $ARGUMENTS',
      scope: 'workspace' as const,
      sourcePath: '/work/repo/.osmat/commands/deploy-check.md',
    },
  ],
}));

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
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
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

vi.mock('../src/state/productCommandsApi', () => ({
  useSlashCommands: () => customCommandsBox.current,
}));

import { MESSAGES } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { buildSessionDraftScopeKey } from '../src/state/useSharedDraft';
import type { RemoteQueueEntry } from '../src/state/useRemotePromptQueue';
import { AgentHubComposer, type AgentHubComposerProps, type AgentHubComposerSubmitPayload } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps, type ComposerDraftHandoff } from '../src/components/AgentHubComposerDock';
import { AgentHubQueuedBanner } from '../src/components/AgentHubQueuedBanner';
import { ComposerToolbar } from '../src/components/ComposerToolbar';
import type { ComposerPromptToolbarConfig } from '../src/components/ComposerPromptToolbarControl';

const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;
const ComposerFn = (AgentHubComposer as unknown as { type: (p: AgentHubComposerProps) => ReactElement }).type;

function findElement(node: ReactNode, pred: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, pred);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (pred(el)) return el;
  return findElement(el.props.children as ReactNode, pred);
}

function installFakeDom(hapticSpy = vi.fn()) {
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
  vi.stubGlobal('document', { hidden: false, visibilityState: 'visible', addEventListener: noop, removeEventListener: noop });
  vi.stubGlobal('window', {
    localStorage: storage(),
    sessionStorage: storage(),
    location: new URL('http://localhost/'),
    OsmatAndroidBridge: { performHaptic: hapticSpy },
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: noop,
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
  return { hapticSpy };
}

function makeRunningSession(hubSessionId: string): RemoteSessionInfo {
  return {
    runnerId: 'dev_1',
    hubSessionId,
    title: 'Active Remote Turn',
    agent: 'codex',
    workspacePath: '/work/repo',
    executionState: 'running',
    controlConnected: true,
    online: true,
    hostGeneration: 'gen-1',
    currentTurnId: 'turn-active-1',
    providerSessionId: 'prov-1',
    model: 'gpt-5.4',
    totalTokens: 0,
    lastEventAtMs: 1_700_000_000_000,
  };
}

function createDockHarness(options: {
  hubSessionId: string;
  onOpenLibrary?: () => void;
  isMobile?: boolean;
  codexGoal?: boolean;
  canSendGoalNow?: boolean;
  canDeliverNow?: boolean;
  canRetryQueueHeadNow?: boolean;
  runningSend?: 'steer' | 'queue';
  queueItems?: RemoteQueueEntry[];
}) {
  const session = makeRunningSession(options.hubSessionId);
  const handoffRef = { current: null as ComposerDraftHandoff | null };
  const pushToast = vi.fn();
  const enqueue = vi.fn(async (_payload: AgentHubComposerSubmitPayload) => true);
  const remove = vi.fn(async (_id: string) => true);
  const steer = vi.fn(async (_id: string, _turnId: string) => true);
  const onDispatchPayload = vi.fn(async (_payload: AgentHubComposerSubmitPayload, _steer?: boolean) => true);

  const dockProps: AgentHubComposerDockProps = {
    startingTurn: false,
    controlPhase: 'idle',
    pushToast,
    sendSessionCommand: vi.fn(async () => true),
    queue: {
      items: options.queueItems ?? [],
      busy: false,
      attachments: [],
      setAttachments: vi.fn(),
      enqueue,
      remove,
      steer,
    } as unknown as AgentHubComposerDockProps['queue'],
    session,
    sessionScopeKey: buildSessionDraftScopeKey(session),
    draftHandoffRef: handoffRef,
    runnerLabel: 'PC-1',
    modelOptions: [],
    codexGoal: options.codexGoal ?? false,
    canSendGoalNow: options.canSendGoalNow ?? false,
    onOpenLibrary: options.onOpenLibrary,
    nativeCommands: [
      { id: 'compact', name: 'compact', description: 'Compact context' },
      { id: 'review', name: 'review', description: 'Review diff' },
    ],
    isMobile: options.isMobile ?? false,
    isEn: true,
    isRemoteRunning: true,
    cmdBusy: false,
    controlPending: false,
    browserOnline: true,
    canDeliverNow: options.canDeliverNow ?? false,
    canRetryQueueHeadNow: options.canRetryQueueHeadNow ?? false,
    canEnqueuePrompt: true,
    canSteer: true,
    runningSend: options.runningSend ?? 'steer',
    syncDrafts: false,
    onDispatchPayload,
  };

  const dockH = createHarness();
  const compH = createHarness();

  const renderBoth = () => {
    const dockTree = renderWithHarness(dockH, () => DockFn(dockProps));
    flushEffects(dockH);
    const composerEl = findElement(dockTree, (el) => el.type === AgentHubComposer);
    const composerProps = composerEl!.props as unknown as AgentHubComposerProps;
    const composerTree = renderWithHarness(compH, () => ComposerFn(composerProps));
    flushEffects(compH);
    const form = findElement(composerTree, (el) => el.type === 'form')!;
    const textarea = findElement(composerTree, (el) => el.type === 'textarea')!;
    const toolbar = findElement(composerTree, (el) => el.type === ComposerToolbar)!;
    return { composerProps, composerTree, form, textarea, toolbar };
  };

  return {
    dockH,
    compH,
    handoffRef,
    pushToast,
    enqueue,
    remove,
    steer,
    onDispatchPayload,
    renderBoth,
  };
}

describe('Quoted slash steer guard and slash-first quote formatting', () => {
  const activeHarnesses: HookHarness[] = [];
  afterEach(() => {
    while (activeHarnesses.length > 0) unmountHarness(activeHarnesses.pop()!);
    vi.unstubAllGlobals();
  });

  it('opens the prompt library from a connected session without sending or clearing the draft', () => {
    installFakeDom();
    const onOpenLibrary = vi.fn();
    const ctx = createDockHarness({ hubSessionId: 'hub_manage_prompts', onOpenLibrary });
    activeHarnesses.push(ctx.dockH, ctx.compH);
    ctx.renderBoth().composerProps.onPromptDraftChange('/review');
    const picker = ctx.renderBoth().toolbar.props.promptPicker as ComposerPromptToolbarConfig;
    picker.onOpenLibrary!();
    expect(onOpenLibrary).toHaveBeenCalledOnce();
    expect(ctx.renderBoth().composerProps.promptDraft).toBe('/review');
    expect(ctx.onDispatchPayload).not.toHaveBeenCalled();
    expect(ctx.enqueue).not.toHaveBeenCalled();
  });

  it('queues quoted /compact and /review with leading slash preserved and matching "Add to queue" label', async () => {
    const { hapticSpy } = installFakeDom();
    const ctx = createDockHarness({ hubSessionId: 'hub_quoted_native' });
    activeHarnesses.push(ctx.dockH, ctx.compH);

    let view = ctx.renderBoth();
    ctx.handoffRef.current!.addQuote!('trace.log', 'error at line 42');
    view.composerProps.onPromptDraftChange('  /compact  ');
    view = ctx.renderBoth();

    expect(view.toolbar.props.sendLabel).toBe(MESSAGES.en.addToQueue);
    (view.form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    await Promise.resolve();
    await Promise.resolve();

    expect(ctx.onDispatchPayload).not.toHaveBeenCalled();
    expect(ctx.enqueue).toHaveBeenCalledTimes(1);
    const wirePrompt = ctx.enqueue.mock.calls[0]?.[0]?.prompt ?? '';
    expect(wirePrompt).toBe('/compact\n\n> **[trace.log]**\n> error at line 42');
    expect(wirePrompt.startsWith('/compact')).toBe(true);
    expect(hapticSpy).toHaveBeenCalledWith('confirm');

    // Second submission with /review and arguments
    ctx.handoffRef.current!.addQuote!('diff.patch', '+const a = 1;');
    view = ctx.renderBoth();
    view.composerProps.onPromptDraftChange('/review focus on edge cases');
    view = ctx.renderBoth();

    expect(view.toolbar.props.sendLabel).toBe(MESSAGES.en.addToQueue);
    (view.form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    await Promise.resolve();
    await Promise.resolve();

    expect(ctx.onDispatchPayload).not.toHaveBeenCalled();
    expect(ctx.enqueue).toHaveBeenCalledTimes(2);
    expect(ctx.enqueue.mock.calls[1]?.[0]?.prompt).toBe(
      '/review focus on edge cases\n\n> **[diff.patch]**\n> +const a = 1;',
    );
  });

  it('queues expanded custom slash commands during an active turn instead of steering', async () => {
    installFakeDom();
    const ctx = createDockHarness({ hubSessionId: 'hub_custom_slash' });
    activeHarnesses.push(ctx.dockH, ctx.compH);

    let view = ctx.renderBoth();
    view.composerProps.onPromptDraftChange('/deploy-check staging');
    view = ctx.renderBoth();

    expect(view.toolbar.props.sendLabel).toBe(MESSAGES.en.addToQueue);
    (view.form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    await Promise.resolve();
    await Promise.resolve();

    expect(ctx.onDispatchPayload).not.toHaveBeenCalled();
    expect(ctx.enqueue).toHaveBeenCalledTimes(1);
    expect(ctx.enqueue.mock.calls[0]?.[0]?.prompt).toBe('Verify release checklist for staging');
  });

  it('enforces slash steer guard across Enter, Cmd+Enter, and mobile touch submit', async () => {
    installFakeDom();

    // Desktop Enter and Cmd+Enter on quoted /compact with runningSend='queue' (Cmd+Enter flips queueIntent to false)
    const desktop = createDockHarness({ hubSessionId: 'hub_keyboard_paths', runningSend: 'queue' });
    activeHarnesses.push(desktop.dockH, desktop.compH);

    let view = desktop.renderBoth();
    desktop.handoffRef.current!.addQuote!('err.txt', 'stack');
    view.composerProps.onPromptDraftChange('/compact');
    view = desktop.renderBoth();

    const cmdEnter = {
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: true,
      repeat: false,
      preventDefault: vi.fn(),
      nativeEvent: { isComposing: false, keyCode: 13 },
    };
    (view.textarea.props.onKeyDown as (e: unknown) => void)(cmdEnter);
    await Promise.resolve();
    await Promise.resolve();

    expect(cmdEnter.preventDefault).toHaveBeenCalledTimes(1);
    expect(desktop.onDispatchPayload).not.toHaveBeenCalled();
    expect(desktop.enqueue).toHaveBeenCalledTimes(1);
    expect(desktop.enqueue.mock.calls[0]?.[0]?.prompt).toBe('/compact\n\n> **[err.txt]**\n> stack');

    // Plain Enter on custom slash command
    view = desktop.renderBoth();
    view.composerProps.onPromptDraftChange('/deploy-check prod');
    view = desktop.renderBoth();
    const plainEnter = {
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      preventDefault: vi.fn(),
      nativeEvent: { isComposing: false, keyCode: 13 },
    };
    (view.textarea.props.onKeyDown as (e: unknown) => void)(plainEnter);
    await Promise.resolve();
    await Promise.resolve();

    expect(desktop.onDispatchPayload).not.toHaveBeenCalled();
    expect(desktop.enqueue).toHaveBeenCalledTimes(2);
    expect(desktop.enqueue.mock.calls[1]?.[0]?.prompt).toBe('Verify release checklist for prod');

    // Mobile touch form submit on quoted /compact
    const mobile = createDockHarness({ hubSessionId: 'hub_mobile_touch', isMobile: true, runningSend: 'steer' });
    activeHarnesses.push(mobile.dockH, mobile.compH);
    let mobileView = mobile.renderBoth();
    mobile.handoffRef.current!.addQuote!('log.txt', 'mobile quote');
    mobileView.composerProps.onPromptDraftChange('/compact');
    mobileView = mobile.renderBoth();

    expect(mobileView.toolbar.props.sendLabel).toBe(MESSAGES.en.addToQueue);
    (mobileView.form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    await Promise.resolve();
    await Promise.resolve();

    expect(mobile.onDispatchPayload).not.toHaveBeenCalled();
    expect(mobile.enqueue).toHaveBeenCalledTimes(1);
    expect(mobile.enqueue.mock.calls[0]?.[0]?.prompt).toBe('/compact\n\n> **[log.txt]**\n> mobile quote');
  });

  it('keeps non-slash quoted prompts quote-first with steer and keeps /goal with quotes blocked', async () => {
    installFakeDom();
    const ctx = createDockHarness({ hubSessionId: 'hub_non_slash_and_goal', codexGoal: true, canSendGoalNow: true });
    activeHarnesses.push(ctx.dockH, ctx.compH);

    // Non-slash quoted prompt -> quote-first & steers immediately
    let view = ctx.renderBoth();
    ctx.handoffRef.current!.addQuote!('notes.md', 'context');
    view.composerProps.onPromptDraftChange('focus on tests');
    view = ctx.renderBoth();

    expect(view.toolbar.props.sendLabel).toBe(MESSAGES.en.sendSteer);
    (view.form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    await Promise.resolve();
    await Promise.resolve();

    expect(ctx.enqueue).not.toHaveBeenCalled();
    expect(ctx.onDispatchPayload).toHaveBeenCalledTimes(1);
    expect(ctx.onDispatchPayload.mock.calls[0]?.[0]?.prompt).toBe('> **[notes.md]**\n> context\n\nfocus on tests');
    expect(ctx.onDispatchPayload.mock.calls[0]?.[1]).toBe(true);

    // /goal with quote -> blocked with toast
    ctx.handoffRef.current!.addQuote!('notes.md', 'goal quote');
    view = ctx.renderBoth();
    view.composerProps.onPromptDraftChange('/goal ship release');
    view = ctx.renderBoth();
    (view.form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    await Promise.resolve();

    expect(ctx.pushToast).toHaveBeenCalledWith('Send quotes in a separate message.');
    expect(ctx.onDispatchPayload).toHaveBeenCalledTimes(1);
    expect(ctx.enqueue).not.toHaveBeenCalled();
  });

  it('dispatches quoted slash commands directly with steer=false when canDeliverNow is true', async () => {
    installFakeDom();
    const ctx = createDockHarness({ hubSessionId: 'hub_direct_slash', canDeliverNow: true });
    activeHarnesses.push(ctx.dockH, ctx.compH);

    let view = ctx.renderBoth();
    ctx.handoffRef.current!.addQuote!('trace.log', 'direct context');
    view.composerProps.onPromptDraftChange('/compact');
    view = ctx.renderBoth();

    (view.form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    await Promise.resolve();
    await Promise.resolve();

    expect(ctx.enqueue).not.toHaveBeenCalled();
    expect(ctx.onDispatchPayload).toHaveBeenCalledTimes(1);
    expect(ctx.onDispatchPayload.mock.calls[0]?.[0]?.prompt).toBe('/compact\n\n> **[trace.log]**\n> direct context');
    expect(ctx.onDispatchPayload.mock.calls[0]?.[1]).toBe(false);
  });

  it('only offers immediate steering for regular queued prompts', async () => {
    installFakeDom();

    const slashBannerHtml = renderToStaticMarkup(
      createElement(AgentHubQueuedBanner, {
        isEn: true,
        queuedPrompt: '/compact\n\n> **[trace.log]**\n> error line 42',
        queuedAttachmentCount: 0,
        queuedState: 'waiting',
        queueLength: 1,
        queueIndex: 0,
        sendingQueued: false,
        canSteer: true,
        onFlushQueuedNow: vi.fn(),
        onEditQueued: vi.fn(),
        onCancelQueued: vi.fn(),
      }),
    );
    expect(slashBannerHtml).not.toContain('Steer now');

    const normalBannerHtml = renderToStaticMarkup(
      createElement(AgentHubQueuedBanner, {
        isEn: true,
        queuedPrompt: '> **[trace.log]**\n> error line 42\n\ncontinue',
        queuedAttachmentCount: 0,
        queuedState: 'waiting',
        queueLength: 1,
        queueIndex: 0,
        sendingQueued: false,
        canSteer: true,
        onFlushQueuedNow: vi.fn(),
        onEditQueued: vi.fn(),
        onCancelQueued: vi.fn(),
      }),
    );
    expect(normalBannerHtml).toContain('aria-label="Steer now"');

    // Failed quoted /compact at queue head while active turn is running: retry re-enqueues without steering
    const retrySlash = createDockHarness({
      hubSessionId: 'hub_retry_slash',
      queueItems: [
        { id: 'q_slash', state: 'failed', error: 'network_offline', command: { text: '/compact\n\n> **[trace.log]**\n> line 1' } },
      ],
    });
    activeHarnesses.push(retrySlash.dockH, retrySlash.compH);
    const slashView = retrySlash.renderBoth();
    await slashView.composerProps.onRetryQueued!();

    expect(retrySlash.remove).toHaveBeenCalledWith('q_slash');
    expect(retrySlash.onDispatchPayload).not.toHaveBeenCalled();
    expect(retrySlash.enqueue).toHaveBeenCalledTimes(1);
    expect(retrySlash.enqueue.mock.calls[0]?.[0]?.prompt).toBe('/compact\n\n> **[trace.log]**\n> line 1');

    // Failed expanded custom slash command retries cleanly
    const retryCustom = createDockHarness({
      hubSessionId: 'hub_retry_custom',
      canRetryQueueHeadNow: true,
      queueItems: [
        { id: 'q_custom', state: 'failed', error: 'network_offline', command: { text: 'Verify release checklist for staging' } },
      ],
    });
    activeHarnesses.push(retryCustom.dockH, retryCustom.compH);
    const customView = retryCustom.renderBoth();
    await customView.composerProps.onRetryQueued!();

    expect(retryCustom.remove).toHaveBeenCalledWith('q_custom');
    expect(retryCustom.onDispatchPayload).toHaveBeenCalledTimes(1);
    expect(retryCustom.onDispatchPayload.mock.calls[0]?.[0]?.prompt).toBe('Verify release checklist for staging');
  });
});
