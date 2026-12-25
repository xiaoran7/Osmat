/**
 * Behavioral regression suite for unified quote trays and shared checkpoint rollback controls
 * (`quote-trays-and-checkpoint-rollback.test.ts`).
 * Covers:
 * - Osmat native `MessageActionRow` (inline & compact `MessageMoreMenu`) quote callbacks.
 * - AgentHub `AgentHubMessageCard`, `AgentHubToolCard`, and `AgentHubActivityGroup` quoting.
 * - `AgentHubComposerDock` per-session quote tray, `formatQuotedPrompt` merge,
 *   `exceedsRemoteCommandBudget` guard, and acceptance-gated quote clearing.
 * - `ContextReviewPanel` two-step inline rollback confirmation + concurrent busy guard.
 * - `CheckpointsModal` `UnifiedDiffViewer` rendering with copy-patch and long-diff folding.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_REMOTE_COMMAND_BYTES, type FileCheckpointRecord } from '@osmat/protocol';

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
      return getSnapshot();
    },
    useContext<T>(ctx: { _currentValue?: T }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue as T;
    },
    useId() {
      const h = harnessBox.current;
      if (!h) return actual.useId();
      return `:h${h.cursor++}:`;
    },
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { formatQuotedPrompt } from '../src/lib/composerSubmitPreflight';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { OsmatProductStore, QuotedSnippet } from '../src/types/product';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubComposer, type AgentHubComposerSubmitPayload } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps, type ComposerDraftHandoff } from '../src/components/AgentHubComposerDock';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { AgentHubToolCard } from '../src/components/AgentHubToolCard';
import { CheckpointRollbackButton, type CheckpointRollbackButtonProps } from '../src/components/CheckpointRollbackControl';
import { CheckpointsModal } from '../src/components/CommandPaletteAndCheckpoints';
import { ComposerQuotesTray } from '../src/components/ComposerAuxiliaryBars';
import { ContextReviewPanel, type ContextReviewPanelProps } from '../src/components/ContextFilesAndReview';
import { MessageActionRow, MessageMoreMenu } from '../src/components/TimelineMessageActions';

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

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement(node)) return extractText((node.props as Record<string, unknown>).children as ReactNode);
  return '';
}

function makeRemoteSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: overrides.runnerId ?? 'dev_1',
    hubSessionId: overrides.hubSessionId ?? 'hub_1',
    title: overrides.title ?? 'Session 1',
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

function makeCheckpoint(id: string, filePath: string, diffPatch: string): FileCheckpointRecord {
  return {
    checkpointId: id,
    sessionId: 'sess-1',
    turn: 1,
    filePath,
    existedBefore: true,
    beforeContent: 'a\n',
    afterContent: 'b\n',
    diffPatch,
    additions: 1,
    deletions: 1,
    createdAt: '2026-12-25T00:00:00.000Z',
    rolledBack: false,
  };
}

const activeHarnesses: HookHarness[] = [];
afterEach(() => {
  while (activeHarnesses.length > 0) unmountHarness(activeHarnesses.pop()!);
});

describe('Unified quote trays across Osmat native and AgentHub remote', () => {
  it('restores onQuote in MessageActionRow (inline and compact MessageMoreMenu) and omits it for empty messages', () => {
    const onQuote = vi.fn();
    const RowComp = (MessageActionRow as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;

    const h1 = createHarness();
    activeHarnesses.push(h1);
    const inlineTree = renderWithHarness(h1, () => RowComp({
      content: 'Hello native reply',
      quoteLabel: 'Osmat Agent',
      entryId: 'e-1',
      onQuote,
    }));
    const quoteButtons: ReactElement<Record<string, unknown>>[] = [];
    walk(inlineTree, (el) => {
      if (el.type === 'button' && (el.props['aria-label'] === '引用' || el.props['aria-label'] === 'Quote')) {
        quoteButtons.push(el);
      }
    });
    expect(quoteButtons).toHaveLength(1);
    (quoteButtons[0]!.props.onClick as () => void)();
    expect(onQuote).toHaveBeenCalledWith('Osmat Agent', 'Hello native reply');

    // Compact mode passes quote handler into MessageMoreMenu
    const h2 = createHarness();
    activeHarnesses.push(h2);
    const compactTree = renderWithHarness(h2, () => RowComp({
      content: 'Compact message',
      quoteLabel: 'User',
      entryId: 'e-2',
      compact: true,
      onQuote,
    }));
    let menuProps: Record<string, unknown> | null = null;
    walk(compactTree, (el) => {
      if (el.type === MessageMoreMenu) menuProps = el.props;
    });
    expect(menuProps).not.toBeNull();
    expect(typeof menuProps!.quote).toBe('function');
    (menuProps!.quote as () => void)();
    expect(onQuote).toHaveBeenCalledWith('User', 'Compact message');

    // Whitespace-only content does not render a quote action
    const h3 = createHarness();
    activeHarnesses.push(h3);
    const emptyTree = renderWithHarness(h3, () => RowComp({
      content: '   ',
      quoteLabel: 'User',
      entryId: 'e-3',
      onQuote,
    }));
    const emptyQuoteBtns: ReactElement<Record<string, unknown>>[] = [];
    walk(emptyTree, (el) => {
      if (el.type === 'button' && (el.props['aria-label'] === '引用' || el.props['aria-label'] === 'Quote')) {
        emptyQuoteBtns.push(el);
      }
    });
    expect(emptyQuoteBtns).toHaveLength(0);

    // ComposerQuotesTray renders an SVG quote icon inside each removable chip
    const trayHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(ComposerQuotesTray, {
          quotes: [{ id: 'q-1', label: 'Codex', text: 'Quoted snippet text' }],
          onRemove: () => {},
        }),
      ),
    );
    expect(trayHtml).toContain('composer-quote-chip');
    expect(trayHtml).toContain('<svg');
    expect(trayHtml).toContain('Codex');
  });

  it('wires Quote actions on AgentHubMessageCard (assistant & user via MessageActionRow), AgentHubToolCard, and AgentHubActivityGroup', () => {
    const onQuote = vi.fn();
    const CardComp = (AgentHubMessageCard as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;
    const RowComp = (MessageActionRow as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;

    const hMsg = createHarness();
    activeHarnesses.push(hMsg);
    const msgTree = renderWithHarness(hMsg, () => CardComp({
      item: { id: 'm1', kind: 'assistant', text: 'Remote assistant answer' },
      agent: 'codex',
      runnerLabel: 'PC-1',
      showFooterActions: true,
      isStreaming: false,
      isEn: true,
      onQuote,
    }));
    let assistantRowProps: Record<string, unknown> | null = null;
    walk(msgTree, (el) => {
      if (el.type === MessageActionRow) assistantRowProps = el.props;
    });
    expect(assistantRowProps).not.toBeNull();
    expect(assistantRowProps!.onQuote).toBe(onQuote);
    const hRow = createHarness();
    activeHarnesses.push(hRow);
    const assistantRowTree = renderWithHarness(hRow, () => RowComp(assistantRowProps!));
    let msgQuoteBtn: ReactElement<Record<string, unknown>> | null = null;
    walk(assistantRowTree, (el) => {
      if (el.type === 'button' && el.props['aria-label'] === 'Quote') msgQuoteBtn = el;
    });
    expect(msgQuoteBtn).not.toBeNull();
    (msgQuoteBtn!.props.onClick as () => void)();
    expect(onQuote).toHaveBeenCalledWith('Reply', 'Remote assistant answer');

    // User message also passes onQuote into MessageActionRow
    const hUserMsg = createHarness();
    activeHarnesses.push(hUserMsg);
    const userMsgTree = renderWithHarness(hUserMsg, () => CardComp({
      item: { id: 'u1', kind: 'user', text: 'Remote user prompt' },
      agent: 'codex',
      runnerLabel: 'PC-1',
      isEn: true,
      onQuote,
    }));
    let userRowProps: Record<string, unknown> | null = null;
    walk(userMsgTree, (el) => {
      if (el.type === MessageActionRow) userRowProps = el.props;
    });
    expect(userRowProps).not.toBeNull();
    expect(userRowProps!.onQuote).toBe(onQuote);

    // Tool card quote button truncates payload to 800 chars and passes displayLabel
    const longOutput = 'x'.repeat(950);
    const ToolComp = (AgentHubToolCard as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;
    const hTool = createHarness();
    activeHarnesses.push(hTool);
    const toolTree = renderWithHarness(hTool, () => ToolComp({
      item: { id: 't1', kind: 'tool', title: 'bash', command: 'echo hi', output: longOutput, status: 'completed' },
      isEn: true,
      compact: true,
      defaultOpen: true,
      onQuote,
    }));
    let toolQuoteBtn: ReactElement<Record<string, unknown>> | null = null;
    walk(toolTree, (el) => {
      if (el.type === 'button' && extractText(el).trim() === 'Quote') toolQuoteBtn = el;
    });
    expect(toolQuoteBtn).not.toBeNull();
    (toolQuoteBtn!.props.onClick as () => void)();
    expect(onQuote).toHaveBeenCalledTimes(2);
    const [toolLabel, toolText] = onQuote.mock.calls[1] as [string, string];
    expect(toolLabel).toBe('Run');
    expect(toolText.length).toBe(800);
    expect(toolText).toContain('echo hi');

    // AgentHubActivityGroup forwards onQuote into AgentHubToolCard
    const groupHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: [{ type: 'tool', item: { id: 't2', kind: 'tool', title: 'read_file', output: 'file body', status: 'completed' } }],
        isEn: true,
        defaultExpanded: true,
        onQuote,
      }),
    );
    expect(groupHtml).toContain('ah-tool-card');
  });

  it('rejects /goal commands when quotes are attached in AgentHubComposer and AgentHubComposerDock while preserving quotes and draft', async () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const noop = () => {};
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: noop,
        removeEventListener: noop,
        requestAnimationFrame: noop,
        cancelAnimationFrame: noop,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { addEventListener: noop, removeEventListener: noop, visibilityState: 'visible' },
    });
    const hComp = createHarness();
    const hDock = createHarness();
    activeHarnesses.push(hComp, hDock);
    try {
      // 1) AgentHubComposer form submit rejects /goal + hasQuotes before calling onSubmitPrompt
      const ComposerFn = (AgentHubComposer as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;
      const composerSubmitSpy = vi.fn(async () => {});
      const composerToasts: string[] = [];
      const composerTree = renderWithHarness(hComp, () => ComposerFn({
        session: makeRemoteSession({ hubSessionId: 'hub_goal_comp' }),
        runnerLabel: 'PC-1',
        codexGoal: true,
        canSendGoalNow: true,
        isMobile: false,
        isEn: true,
        isRemoteRunning: true,
        cmdBusy: false,
        browserOnline: true,
        canDeliverNow: false,
        canEnqueuePrompt: true,
        canSteer: true,
        promptDraft: '/goal ship',
        queuedPrompt: '',
        attachments: [],
        hasQuotes: true,
        setAttachments: vi.fn(),
        onPromptDraftChange: vi.fn(),
        onSubmitPrompt: composerSubmitSpy,
        onInterrupt: vi.fn(),
        onFlushQueuedNow: vi.fn(),
        onEditQueued: vi.fn(),
        onCancelQueued: vi.fn(),
        onToast: (m: string) => composerToasts.push(m),
      }));
      let formEl: ReactElement<Record<string, unknown>> | null = null;
      walk(composerTree, (el) => {
        if (el.type === 'form') formEl = el;
      });
      expect(formEl).not.toBeNull();
      (formEl!.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: noop });
      expect(composerSubmitSpy).not.toHaveBeenCalled();
      expect(composerToasts).toContain('Send quotes in a separate message.');

      // 2) AgentHubComposerDock rejects /goal + quotes before formatQuotedPrompt, preserving quotes and draft,
      //    and dispatches /goal along the Goal path (steer=false) once quotes are removed.
      const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;
      const dispatched: Array<{ payload: AgentHubComposerSubmitPayload; steer?: boolean }> = [];
      const enqueued: AgentHubComposerSubmitPayload[] = [];
      const dockToasts: string[] = [];
      const handoffRef: { current: ComposerDraftHandoff | null } = { current: null };
      const goalSession = makeRemoteSession({ hubSessionId: 'hub_goal_dock' });
      const dockProps: AgentHubComposerDockProps = {
        agentHub: {
          activeItems: [],
          startingTurn: false,
          controlPhase: 'idle',
          pushToast: (m: string) => dockToasts.push(m),
          sendSessionCommand: vi.fn(async () => true),
          queue: {
            items: [],
            busy: false,
            attachments: [],
            setAttachments: vi.fn(),
            enqueue: vi.fn(async (p: AgentHubComposerSubmitPayload) => {
              enqueued.push(p);
              return true;
            }),
            remove: vi.fn(async () => true),
            steer: vi.fn(async () => true),
          },
        } as unknown as AgentHubComposerDockProps['agentHub'],
        session: goalSession,
        sessionScopeKey: `ep:${goalSession.runnerId}:${goalSession.hubSessionId}`,
        draftHandoffRef: handoffRef,
        runnerLabel: 'PC-1',
        modelOptions: [],
        codexGoal: true,
        canSendGoalNow: true,
        isMobile: false,
        isEn: true,
        isRemoteRunning: true,
        cmdBusy: false,
        controlPending: false,
        browserOnline: true,
        canDeliverNow: false,
        canEnqueuePrompt: true,
        canSteer: true,
        syncDrafts: false,
        onDispatchPayload: vi.fn(async (p: AgentHubComposerSubmitPayload, steer?: boolean) => {
          dispatched.push({ payload: p, steer });
          return true;
        }),
      };

      const renderDock = () => {
        const tree = renderWithHarness(hDock, () => DockFn(dockProps));
        flushEffects(hDock);
        let trayQuotes: ReadonlyArray<QuotedSnippet> = [];
        let onRemove: ((id: string) => void) | null = null;
        let composerProps: Record<string, unknown> | null = null;
        walk(tree, (el) => {
          if (el.type === ComposerQuotesTray) {
            trayQuotes = el.props.quotes as ReadonlyArray<QuotedSnippet>;
            onRemove = el.props.onRemove as (id: string) => void;
          }
          if (el.type === AgentHubComposer) composerProps = el.props;
        });
        return { trayQuotes, onRemove, composerProps: composerProps! };
      };

      const initial = renderDock();
      (initial.composerProps.onPromptDraftChange as (v: string) => void)('/goal ship');
      handoffRef.current!.addQuote!('Quote', 'context');
      const withQuote = renderDock();
      expect(withQuote.trayQuotes).toHaveLength(1);
      expect(withQuote.composerProps.promptDraft).toBe('/goal ship');

      await (withQuote.composerProps.onSubmitPrompt as (p: AgentHubComposerSubmitPayload, queue?: boolean) => Promise<void>)(
        { prompt: '/goal ship' },
        false,
      );
      expect(dispatched).toHaveLength(0);
      expect(enqueued).toHaveLength(0);
      expect(dockToasts).toContain('Send quotes in a separate message.');

      // Both quote and draft remain intact after rejection
      const afterReject = renderDock();
      expect(afterReject.trayQuotes).toHaveLength(1);
      expect(afterReject.composerProps.promptDraft).toBe('/goal ship');

      // Removing the quote allows /goal ship to dispatch via the Goal path (steer=false)
      afterReject.onRemove!(afterReject.trayQuotes[0]!.id);
      const withoutQuote = renderDock();
      expect(withoutQuote.trayQuotes).toHaveLength(0);
      await (withoutQuote.composerProps.onSubmitPrompt as (p: AgentHubComposerSubmitPayload, queue?: boolean) => Promise<void>)(
        { prompt: '/goal ship' },
        false,
      );
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.payload.prompt).toBe('/goal ship');
      expect(dispatched[0]!.steer).toBe(false);
    } finally {
      unmountHarness(hComp);
      unmountHarness(hDock);
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDocument });
    }
  });

  it('manages per-session remote quotes in AgentHubComposerDock, merges with formatQuotedPrompt, enforces byte budget, and clears only on acceptance', async () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const noop = () => {};
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { addEventListener: noop, removeEventListener: noop },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { addEventListener: noop, removeEventListener: noop, visibilityState: 'visible' },
    });
    const h = createHarness();
    activeHarnesses.push(h);
    try {
      const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;
    const dispatched: AgentHubComposerSubmitPayload[] = [];
    const enqueued: AgentHubComposerSubmitPayload[] = [];
    const toasts: string[] = [];
    let acceptDispatch = false;

    const handoffRef: { current: ComposerDraftHandoff | null } = { current: null };
    const makeProps = (session: RemoteSessionInfo, overrides: Partial<AgentHubComposerDockProps> = {}): AgentHubComposerDockProps => ({
      agentHub: {
        activeItems: [],
        startingTurn: false,
        controlPhase: 'idle',
        pushToast: (m: string) => toasts.push(m),
        sendSessionCommand: vi.fn(async () => true),
        queue: {
          items: [],
          busy: false,
          attachments: [],
          setAttachments: vi.fn(),
          enqueue: vi.fn(async (p: AgentHubComposerSubmitPayload) => {
            enqueued.push(p);
            return true;
          }),
          remove: vi.fn(async () => true),
          steer: vi.fn(async () => true),
        },
      } as unknown as AgentHubComposerDockProps['agentHub'],
      session,
      sessionScopeKey: `ep:${session.runnerId}:${session.hubSessionId}`,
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
      onDispatchPayload: vi.fn(async (p: AgentHubComposerSubmitPayload) => {
        dispatched.push(p);
        return acceptDispatch;
      }),
      ...overrides,
    });

    const sessA = makeRemoteSession({ hubSessionId: 'hub_quote_A' });
    const sessB = makeRemoteSession({ hubSessionId: 'hub_quote_B' });

    const renderDock = (props: AgentHubComposerDockProps) => {
      const tree = renderWithHarness(h, () => DockFn(props));
      flushEffects(h);
      return tree;
    };

    const getTrayAndComposer = (tree: ReactElement) => {
      let trayQuotes: ReadonlyArray<QuotedSnippet> = [];
      let onRemove: ((id: string) => void) | null = null;
      let composerProps: Record<string, unknown> | null = null;
      walk(tree, (el) => {
        if (el.type === ComposerQuotesTray) {
          trayQuotes = el.props.quotes as ReadonlyArray<QuotedSnippet>;
          onRemove = el.props.onRemove as (id: string) => void;
        }
        if (el.type === AgentHubComposer) composerProps = el.props;
      });
      return { trayQuotes, onRemove, composerProps };
    };

    const propsA = makeProps(sessA);
    renderDock(propsA);
    handoffRef.current!.addQuote!('Codex', 'Line one\nLine two');
    const afterAddA = getTrayAndComposer(renderDock(propsA));
    expect(afterAddA.trayQuotes).toHaveLength(1);
    expect(afterAddA.composerProps!.hasQuotes).toBe(true);

    // Switching to session B isolates quotes; returning to A restores A's quote
    const propsB = makeProps(sessB);
    expect(getTrayAndComposer(renderDock(propsB)).trayQuotes).toHaveLength(0);
    const backToA = getTrayAndComposer(renderDock(propsA));
    expect(backToA.trayQuotes).toHaveLength(1);

    // Oversized quote is blocked by exceedsRemoteCommandBudget and keeps quotes intact
    handoffRef.current!.addQuote!('Huge', 'a'.repeat(MAX_REMOTE_COMMAND_BYTES + 1024));
    const oversizedA = getTrayAndComposer(renderDock(propsA));
    expect(oversizedA.trayQuotes).toHaveLength(2);
    await (oversizedA.composerProps!.onSubmitPrompt as (p: AgentHubComposerSubmitPayload) => Promise<void>)({ prompt: 'Explain' });
    expect(dispatched).toHaveLength(0);
    expect(toasts.length).toBeGreaterThan(0);

    // Remove the oversized quote chip
    oversizedA.onRemove!(oversizedA.trayQuotes[1]!.id);
    const singleQuoteA = getTrayAndComposer(renderDock(propsA));
    expect(singleQuoteA.trayQuotes).toHaveLength(1);

    // Rejected dispatch does NOT clear quotes
    acceptDispatch = false;
    await (singleQuoteA.composerProps!.onSubmitPrompt as (p: AgentHubComposerSubmitPayload) => Promise<void>)({ prompt: 'Explain this' });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.prompt).toBe(formatQuotedPrompt('Explain this', [{ label: 'Codex', text: 'Line one\nLine two' }]));
    expect(getTrayAndComposer(renderDock(propsA)).trayQuotes).toHaveLength(1);

    // Accepted dispatch clears quotes
    acceptDispatch = true;
    const readyA = getTrayAndComposer(renderDock(propsA));
    await (readyA.composerProps!.onSubmitPrompt as (p: AgentHubComposerSubmitPayload) => Promise<void>)({ prompt: 'Explain this' });
    expect(dispatched).toHaveLength(2);
    expect(getTrayAndComposer(renderDock(propsA)).trayQuotes).toHaveLength(0);

    // Deferred enqueue also merges quotes and clears on acceptance
    handoffRef.current!.addQuote!('Run', 'npm test failed');
    const deferredProps = makeProps(sessA, { canDeliverNow: false, canEnqueuePrompt: true });
    const queuedA = getTrayAndComposer(renderDock(deferredProps));
    expect(queuedA.trayQuotes).toHaveLength(1);
    await (queuedA.composerProps!.onSubmitPrompt as (p: AgentHubComposerSubmitPayload) => Promise<void>)({ prompt: 'Fix it' });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.prompt).toBe(formatQuotedPrompt('Fix it', [{ label: 'Run', text: 'npm test failed' }]));
    expect(getTrayAndComposer(renderDock(deferredProps)).trayQuotes).toHaveLength(0);
    } finally {
      unmountHarness(h);
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDocument });
    }
  });
});

describe('Shared checkpoint rollback confirmation and UnifiedDiffViewer parity', () => {
  it('requires two-step inline confirmation and blocks concurrent rollbacks in ContextReviewPanel', async () => {
    let resolveRollback!: () => void;
    const rollbackSpy = vi.fn(() => new Promise<void>((res) => { resolveRollback = res; }));
    const cp = makeCheckpoint('cp-rev-1', 'src/app.ts', '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new');
    const store = {
      connectionMode: 'local',
      selectedWorkspacePath: '/work/osmat',
      activeSession: { sessionId: 'sess-1', entries: [] },
      checkpoints: [cp],
      hostCapabilities: { workspaceRoot: '/work/osmat' },
      rollbackCheckpoint: rollbackSpy,
    } as unknown as OsmatProductStore;

    const ReviewComp = (ContextReviewPanel as unknown as { type: (p: ContextReviewPanelProps) => ReactElement }).type;
    const h = createHarness();
    activeHarnesses.push(h);
    const renderPanel = () => {
      const tree = renderWithHarness(h, () => ReviewComp({ store, active: true }));
      flushEffects(h);
      return tree;
    };

    const findControl = (tree: ReactElement) => {
      let ctrlProps: CheckpointRollbackButtonProps | null = null;
      walk(tree, (el) => {
        if (el.type === CheckpointRollbackButton) ctrlProps = el.props as unknown as CheckpointRollbackButtonProps;
      });
      expect(ctrlProps).not.toBeNull();
      const buttons: Array<{ disabled: boolean; label: string; onClick: () => void }> = [];
      walk(CheckpointRollbackButton(ctrlProps!), (el) => {
        if (el.type === 'button') {
          buttons.push({
            disabled: Boolean(el.props.disabled),
            label: extractText(el),
            onClick: (el.props.onClick as (() => void) | undefined) ?? (() => {}),
          });
        }
      });
      return { ctrlProps: ctrlProps!, buttons };
    };

    // First click enters inline confirmation without calling store.rollbackCheckpoint
    const idle = findControl(renderPanel());
    expect(idle.buttons).toHaveLength(1);
    idle.buttons[0]!.onClick();
    expect(rollbackSpy).not.toHaveBeenCalled();

    // Cancel exits confirmation cleanly
    const confirming = findControl(renderPanel());
    expect(confirming.buttons).toHaveLength(2);
    confirming.buttons[1]!.onClick();
    expect(findControl(renderPanel()).buttons).toHaveLength(1);
    expect(rollbackSpy).not.toHaveBeenCalled();

    // Confirm triggers rollback once and ref guard blocks rapid duplicate clicks
    findControl(renderPanel()).buttons[0]!.onClick();
    const confirmBtn = findControl(renderPanel()).buttons[0]!;
    confirmBtn.onClick();
    confirmBtn.onClick();
    expect(rollbackSpy).toHaveBeenCalledTimes(1);
    expect(rollbackSpy).toHaveBeenCalledWith('cp-rev-1');

    const busy = findControl(renderPanel());
    expect(busy.buttons).toHaveLength(1);
    expect(busy.buttons[0]!.disabled).toBe(true);

    resolveRollback();
    await Promise.resolve();
    await Promise.resolve();
    const settled = findControl(renderPanel());
    expect(settled.buttons[0]!.disabled).toBe(false);
  });

  it('renders CheckpointsModal diffs through UnifiedDiffViewer with copy-diff and long-diff folding', () => {
    const longPatchLines = [
      '--- a/src/big.ts',
      '+++ b/src/big.ts',
      '@@ -1,1 +1,160 @@',
      '-const oldVal = 0;',
      ...Array.from({ length: 160 }, (_, i) => `+export const line_${i} = ${i};`),
    ].join('\n');

    const store = {
      checkpointsModalOpen: true,
      setCheckpointsModalOpen: vi.fn(),
      activeSession: { sessionId: 'sess-1' },
      checkpoints: [makeCheckpoint('cp-big', 'src/big.ts', longPatchLines)],
      rollbackCheckpoint: vi.fn(async () => {}),
    } as unknown as OsmatProductStore;

    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(CheckpointsModal, { store })),
    );
    expect(html).toContain('ah-diff-viewer-wrap is-compact');
    expect(html).toContain('Copy diff');
    expect(html).toContain('ah-diff-gutter');
    expect(html).toContain('ah-diff-more-row');
    expect(html).not.toContain('tool-bounded-scroll');
  });
});
