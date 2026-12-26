/**
 * Regression suite for Timeline Message Edit & Branch actions (`timeline-edit-branch-actions.test.ts`).
 * Verifies:
 * 1. `MessageActionRow` & `MessageMoreMenu` expose Edit (user-only when `onEditResend` is provided)
 *    and Branch (`onBranchEntry`) with EN/ZH labels and disable both while streaming or on empty text.
 * 2. `OsmatRemoteTimeline` wires stable `onEditResend` -> inline editor (`Ctrl/Cmd+Enter` submits
 *    `editUserEntryAndRerun`, `Escape` cancels cleanly, switching `sessionId` clears edit state)
 *    and `onBranchEntry` -> `store.branchFromEntry(sessionId, entryId)`.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function sameDeps(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps as never);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      h.memos[idx] = { value: fn, deps };
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useSyncExternalStore(sub: () => () => void, getSnap: () => unknown, getServer?: () => unknown) {
      return harnessBox.current
        ? (typeof document !== 'undefined' ? getSnap() : (getServer ?? getSnap)())
        : actual.useSyncExternalStore(sub, getSnap, getServer);
    },
  };
});

import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { MessageActionRow, MessageMoreMenu } from '../src/components/TimelineMessageActions';
import { I18nProvider } from '../src/i18n/messages';
import { useProductRunActions } from '../src/state/productRunActions';
import type { ActiveStreamingRun, OsmatProductStore } from '../src/types/product';

function createHarness(): HookHarness {
  return { states: [], refs: [], memos: [], stateIdx: 0, refIdx: 0, memoIdx: 0, effects: [], effectIdx: 0 };
}

function renderWithHarness<P>(component: unknown, props: P, h: HookHarness): ReactNode {
  const fn = (component as { type?: (p: P) => ReactNode }).type ?? (component as (p: P) => ReactNode);
  h.stateIdx = 0;
  h.refIdx = 0;
  h.memoIdx = 0;
  h.effectIdx = 0;
  harnessBox.current = h;
  try {
    const tree = fn(props);
    for (const eff of h.effects) {
      if (!eff.cleanup) {
        const cleanup = eff.fn();
        eff.cleanup = typeof cleanup === 'function' ? cleanup : () => {};
      }
    }
    return tree;
  } finally {
    harnessBox.current = null;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff.cleanup?.();
}

function collectElements(node: ReactNode, targetType: unknown, out: ReactElement[] = []): ReactElement[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, targetType, out);
    return out;
  }
  if (isValidElement(node)) {
    if (node.type === targetType) out.push(node);
    const props = node.props as Record<string, unknown>;
    if (props.children !== undefined) collectElements(props.children as ReactNode, targetType, out);
  } else if (typeof node === 'object' && 'children' in node) {
    collectElements((node as { children?: ReactNode }).children, targetType, out);
  }
  return out;
}

function makeEntries(prefix = ''): SessionTreeEntry[] {
  return [
    { id: `${prefix}u1`, parentId: null, timestamp: '2026-12-24T00:01:00Z', kind: 'user', harnessMode: 'auto', content: 'Original prompt' },
    { id: `${prefix}a1`, parentId: `${prefix}u1`, timestamp: '2026-12-24T00:01:05Z', kind: 'assistant', harnessMode: 'auto', content: 'Initial reply' },
  ];
}

function makeStore(overrides: Partial<OsmatProductStore> & { sessionId?: string; entries?: SessionTreeEntry[] } = {}): OsmatProductStore {
  const entries = overrides.entries ?? makeEntries();
  const sessionId = overrides.sessionId ?? 'sess-1';
  return {
    activeSession: {
      sessionId,
      modelId: 'm1',
      entries,
      activeLeafId: entries.at(-1)?.id ?? null,
      todos: [],
    } as unknown as PersistentChatSession,
    streamingRun: null,
    models: [{ id: 'm1', displayName: 'Osmat Model' }],
    findInChatOpen: false,
    findInChatQuery: '',
    sessionHistory: undefined,
    addQuote: vi.fn(),
    branchFromEntry: vi.fn().mockResolvedValue(undefined),
    switchSessionBranchLeaf: vi.fn().mockResolvedValue(undefined),
    editUserEntryAndRerun: vi.fn().mockResolvedValue(true),
    regenerateFromEntry: vi.fn().mockResolvedValue(true),
    retryLastTurn: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as OsmatProductStore;
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('TimelineMessageActions Edit & Branch wiring', () => {
  it('renders Edit with EN/ZH labels only when onEditResend is provided and disables Edit/Branch while streaming or empty', () => {
    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MessageActionRow, {
          content: 'Hello world',
          quoteLabel: 'User',
          entryId: 'u1',
          onEditResend: () => {},
          onBranchEntry: () => {},
        }),
      ),
    );
    expect(enHtml).toContain('aria-label="Edit"');
    expect(enHtml).toContain('aria-label="Copy"');
    expect(enHtml).toContain('aria-label="More message actions"');

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MessageActionRow, {
          content: '你好世界',
          quoteLabel: '用户消息',
          entryId: 'u1',
          onEditResend: () => {},
          onBranchEntry: () => {},
        }),
      ),
    );
    expect(zhHtml).toContain('aria-label="编辑"');

    // Assistant row without onEditResend must not render Edit button
    const assistantHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MessageActionRow, {
          content: 'Assistant answer',
          quoteLabel: 'Model',
          entryId: 'a1',
          onBranchEntry: () => {},
        }),
      ),
    );
    expect(assistantHtml).not.toContain('aria-label="Edit"');
    expect(assistantHtml).toContain('aria-label="More message actions"');

    // Streaming or empty text disables both Edit and Branch and guards their handlers
    for (const scenario of [
      { content: 'Hello', retryDisabled: true },
      { content: '   ', retryDisabled: false },
    ]) {
      const onEditResend = vi.fn();
      const onBranchEntry = vi.fn();
      const h = createHarness();
      const tree = renderWithHarness(
        MessageActionRow,
        {
          content: scenario.content,
          quoteLabel: 'User',
          entryId: 'u1',
          retryDisabled: scenario.retryDisabled,
          onEditResend,
          onBranchEntry,
        },
        h,
      );
      const editBtn = collectElements(tree, 'button').find(
        (b) => (b.props as { 'aria-label'?: string })['aria-label'] === '编辑',
      );
      expect(editBtn).toBeDefined();
      expect((editBtn!.props as { disabled?: boolean }).disabled).toBe(true);
      (editBtn!.props as { onClick: () => void }).onClick();
      expect(onEditResend).not.toHaveBeenCalled();

      const moreMenu = collectElements(tree, MessageMoreMenu)[0];
      expect(moreMenu).toBeDefined();
      const menuProps = moreMenu!.props as { branch?: () => void; branchDisabled?: boolean };
      expect(menuProps.branchDisabled).toBe(true);
      menuProps.branch?.();
      expect(onBranchEntry).not.toHaveBeenCalled();
      unmountHarness(h);
    }
  });

  it('opens inline editor on Edit click, submits editUserEntryAndRerun on Ctrl/Cmd+Enter, cancels on Escape, and clears on thread switch', async () => {
    const editUserEntryAndRerun = vi.fn().mockResolvedValue(undefined) as unknown as OsmatProductStore['editUserEntryAndRerun'];
    const branchFromEntry = vi.fn().mockResolvedValue(undefined);
    const store1 = makeStore({ sessionId: 'sess-1', editUserEntryAndRerun, branchFromEntry });
    const chatPrefs = { showReasoning: false, showToolActivity: true, mergeAdjacentTools: true, showTimestamps: false, suggestedReplies: false };
    const h = createHarness();

    // Initial render: user & assistant MessageActionRow both receive onBranchEntry; only user receives onEditResend
    const tree1 = renderWithHarness(OsmatRemoteTimeline, { store: store1, isMobile: false, chatPrefs }, h);
    const actionRows1 = collectElements(tree1, MessageActionRow);
    expect(actionRows1).toHaveLength(2);

    const userRowProps = actionRows1[0]!.props as {
      entryId: string;
      content: string;
      onEditResend?: (id: string, text: string) => void;
      onBranchEntry?: (id: string) => void;
    };
    const asstRowProps = actionRows1[1]!.props as {
      entryId: string;
      onEditResend?: (id: string, text: string) => void;
      onBranchEntry?: (id: string) => void;
    };
    expect(typeof userRowProps.onEditResend).toBe('function');
    expect(typeof userRowProps.onBranchEntry).toBe('function');
    expect(asstRowProps.onEditResend).toBeUndefined();
    expect(typeof asstRowProps.onBranchEntry).toBe('function');

    // Trigger Branch on both user and assistant entries
    userRowProps.onBranchEntry?.('u1');
    expect(branchFromEntry).toHaveBeenCalledWith('sess-1', 'u1');
    asstRowProps.onBranchEntry?.('a1');
    expect(branchFromEntry).toHaveBeenCalledWith('sess-1', 'a1');

    // Click Edit on user message -> opens inline editor pre-filled with entry text
    userRowProps.onEditResend?.(userRowProps.entryId, userRowProps.content);
    const treeEditing = renderWithHarness(OsmatRemoteTimeline, { store: store1, isMobile: false, chatPrefs }, h);
    const textarea1 = collectElements(treeEditing, 'textarea')[0];
    expect(textarea1).toBeDefined();
    expect((textarea1!.props as { value: string }).value).toBe('Original prompt');

    // Escape cancels cleanly without calling editUserEntryAndRerun
    const escPrevent = vi.fn();
    (textarea1!.props as { onKeyDown: (e: unknown) => void }).onKeyDown({ key: 'Escape', preventDefault: escPrevent });
    expect(escPrevent).toHaveBeenCalledTimes(1);
    const treeAfterEsc = renderWithHarness(OsmatRemoteTimeline, { store: store1, isMobile: false, chatPrefs }, h);
    expect(collectElements(treeAfterEsc, 'textarea')).toHaveLength(0);
    expect(editUserEntryAndRerun).not.toHaveBeenCalled();

    // Open Edit again, modify draft, and submit with Ctrl+Enter
    userRowProps.onEditResend?.('u1', 'Original prompt');
    let treeCtrl = renderWithHarness(OsmatRemoteTimeline, { store: store1, isMobile: false, chatPrefs }, h);
    const taCtrl = collectElements(treeCtrl, 'textarea')[0]!;
    (taCtrl.props as { onChange: (e: { target: { value: string } }) => void }).onChange({ target: { value: '  Edited via Ctrl  ' } });
    treeCtrl = renderWithHarness(OsmatRemoteTimeline, { store: store1, isMobile: false, chatPrefs }, h);
    const taCtrlUpdated = collectElements(treeCtrl, 'textarea')[0]!;
    const ctrlPrevent = vi.fn();
    (taCtrlUpdated.props as { onKeyDown: (e: unknown) => void }).onKeyDown({
      key: 'Enter',
      ctrlKey: true,
      metaKey: false,
      preventDefault: ctrlPrevent,
    });
    expect(ctrlPrevent).toHaveBeenCalledTimes(1);
    expect(editUserEntryAndRerun).toHaveBeenCalledWith('u1', 'Edited via Ctrl');
    await Promise.resolve();
    await Promise.resolve();
    const treeAfterCtrl = renderWithHarness(OsmatRemoteTimeline, { store: store1, isMobile: false, chatPrefs }, h);
    expect(collectElements(treeAfterCtrl, 'textarea')).toHaveLength(0);

    // Open Edit again and submit with Cmd+Enter (macOS)
    userRowProps.onEditResend?.('u1', 'Original prompt');
    let treeCmd = renderWithHarness(OsmatRemoteTimeline, { store: store1, isMobile: false, chatPrefs }, h);
    (collectElements(treeCmd, 'textarea')[0]!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'Edited via Cmd' },
    });
    treeCmd = renderWithHarness(OsmatRemoteTimeline, { store: store1, isMobile: false, chatPrefs }, h);
    (collectElements(treeCmd, 'textarea')[0]!.props as { onKeyDown: (e: unknown) => void }).onKeyDown({
      key: 'Enter',
      ctrlKey: false,
      metaKey: true,
      preventDefault: vi.fn(),
    });
    expect(editUserEntryAndRerun).toHaveBeenCalledWith('u1', 'Edited via Cmd');
    await Promise.resolve();
    await Promise.resolve();

    // Open Edit and switch active thread mid-edit -> clears editingEntryId cleanly
    userRowProps.onEditResend?.('u1', 'Original prompt');
    const treeMidEdit = renderWithHarness(OsmatRemoteTimeline, { store: store1, isMobile: false, chatPrefs }, h);
    expect(collectElements(treeMidEdit, 'textarea')).toHaveLength(1);

    const store2 = makeStore({ sessionId: 'sess-2', entries: makeEntries('s2_'), editUserEntryAndRerun, branchFromEntry });
    renderWithHarness(OsmatRemoteTimeline, { store: store2, isMobile: false, chatPrefs }, h);
    const treeAfterSwitch = renderWithHarness(OsmatRemoteTimeline, { store: store2, isMobile: false, chatPrefs }, h);
    expect(collectElements(treeAfterSwitch, 'textarea')).toHaveLength(0);
    unmountHarness(h);
  });

  it('exposes Edit and Branch inside MessageMoreMenu when compact=true (mobile / branch rows)', () => {
    const onEditResend = vi.fn();
    const onBranchEntry = vi.fn();
    const h = createHarness();
    const tree = renderWithHarness(
      MessageActionRow,
      {
        content: 'Compact prompt',
        quoteLabel: 'User',
        entryId: 'u-compact',
        compact: true,
        onEditResend,
        onBranchEntry,
      },
      h,
    );
    const moreMenu = collectElements(tree, MessageMoreMenu)[0];
    expect(moreMenu).toBeDefined();
    const menuProps = moreMenu!.props as {
      edit?: () => void;
      editDisabled?: boolean;
      branch?: () => void;
      branchDisabled?: boolean;
    };
    expect(menuProps.editDisabled).toBe(false);
    expect(menuProps.branchDisabled).toBe(false);
    menuProps.edit?.();
    expect(onEditResend).toHaveBeenCalledWith('u-compact', 'Compact prompt');
    menuProps.branch?.();
    expect(onBranchEntry).toHaveBeenCalledWith('u-compact');
    unmountHarness(h);
  });

  it('aligns timeline rerun controls to global streamingRun and preserves inline edit draft with toast feedback when locked', async () => {
    const entriesB = makeEntries('b_');
    const sessionB = {
      sessionId: 'sess-b',
      title: 'Session B',
      pinned: false,
      archived: false,
      modelId: 'm1',
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:01:05Z',
      entries: entriesB,
      activeLeafId: 'b_a1',
      todos: [],
    } as unknown as PersistentChatSession;
    const activeRunA: ActiveStreamingRun = {
      runId: 'run-a',
      sessionId: 'sess-a',
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: 'Streaming in A...',
      activeTools: [],
      todos: [],
    };
    const pushToast = vi.fn();
    const sendPromptMock = vi.fn().mockResolvedValue(true);
    const streamingRunRef = { current: activeRunA as ActiveStreamingRun | null };
    const startingRunRef = { current: false };
    const actionsHarness = createHarness();
    const runActions = renderWithHarness(
      () =>
        useProductRunActions({
          connectionMode: 'server-hub',
          settings: {} as never,
          hostCapabilities: {} as never,
          models: [],
          selectedWorkspacePath: '',
          selectedAgentId: 'osmat',
          strengthProfile: 'auto',
          selectedModelId: 'm1',
          harnessMode: 'auto',
          executionPlane: 'cloud-hub',
          effortLevel: '',
          quotesByScopeRef: { current: {} },
          imagesByScopeRef: { current: {} },
          clearQuotes: vi.fn(),
          clearImageAttachments: vi.fn(),
          pendingApproval: null,
          setPendingApprovals: vi.fn(),
          setActivePageState: vi.fn(),
          setSessions: vi.fn(),
          setStreamingRun: vi.fn(),
          setLastRunAborted: vi.fn(),
          setQueuedBySession: vi.fn(),
          setCheckpoints: vi.fn(),
          setCompiledPrompt: vi.fn(),
          setActiveSessionId: vi.fn(),
          enqueuePrompt: vi.fn(),
          removeQueuedPrompt: vi.fn(),
          pushToast,
          refreshAgentHub: vi.fn().mockResolvedValue(undefined),
          refreshBootstrap: vi.fn().mockResolvedValue(undefined),
          activeSessionIdRef: { current: 'sess-b' },
          sessionsRef: { current: [sessionB] },
          streamingRunRef,
          queuedBySessionRef: { current: {} },
          runAbortRef: { current: null },
          manualAbortedRef: { current: false },
          startingRunRef,
          runEpochRef: { current: 1 },
          activeRunSettledRef: { current: null },
          deletedSessionIdsRef: { current: new Set() },
          sendPromptRef: { current: sendPromptMock },
        }),
      {},
      actionsHarness,
    ) as ReturnType<typeof useProductRunActions>;

    const chatPrefs = { showReasoning: false, showToolActivity: true, mergeAdjacentTools: true, showTimestamps: false, suggestedReplies: false };
    const timelineHarness = createHarness();
    const makeCrossStore = (streamingRun: ActiveStreamingRun | null) =>
      makeStore({
        sessionId: 'sess-b',
        entries: entriesB,
        streamingRun,
        editUserEntryAndRerun: runActions.editUserEntryAndRerun,
        regenerateFromEntry: runActions.regenerateFromEntry,
        retryLastTurn: runActions.retryLastTurn,
      });

    // Open inline editor while idle first, then session A starts streaming
    const idleTree = renderWithHarness(OsmatRemoteTimeline, { store: makeCrossStore(null), isMobile: false, chatPrefs }, timelineHarness);
    const userRow = collectElements(idleTree, MessageActionRow)[0]!;
    (userRow.props as { onEditResend: (id: string, text: string) => void }).onEditResend('b_u1', 'Original prompt');
    let editTree = renderWithHarness(OsmatRemoteTimeline, { store: makeCrossStore(null), isMobile: false, chatPrefs }, timelineHarness);
    (collectElements(editTree, 'textarea')[0]!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'Draft edited while A runs' },
    });

    // Re-render while session A is streaming: buttons disabled, shortcut blocked, race click preserves editor + draft
    editTree = renderWithHarness(OsmatRemoteTimeline, { store: makeCrossStore(activeRunA), isMobile: false, chatPrefs }, timelineHarness);
    const asstRowWhileLocked = collectElements(editTree, MessageActionRow)[0]!;
    expect((asstRowWhileLocked.props as { retryDisabled?: boolean }).retryDisabled).toBe(true);
    const saveBtn = collectElements(editTree, 'button').find(
      (b) => (b.props as { children?: unknown }).children === '保存并重发',
    )!;
    expect((saveBtn.props as { disabled?: boolean }).disabled).toBe(true);

    // Race window: direct click on Save & Resend while global lock is active
    (saveBtn.props as { onClick: () => void }).onClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(sendPromptMock).not.toHaveBeenCalled();
    expect(pushToast).toHaveBeenCalledWith('当前已有对话正在运行，请稍候或先中止');

    // Inline editor must remain open with the user's draft intact
    const treeStillEditing = renderWithHarness(OsmatRemoteTimeline, { store: makeCrossStore(activeRunA), isMobile: false, chatPrefs }, timelineHarness);
    const preservedTa = collectElements(treeStillEditing, 'textarea')[0];
    expect(preservedTa).toBeDefined();
    expect((preservedTa!.props as { value: string }).value).toBe('Draft edited while A runs');

    // Regenerate & retryLastTurn also return false + toast while locked
    expect(await runActions.regenerateFromEntry('b_a1')).toBe(false);
    expect(await runActions.retryLastTurn()).toBe(false);
    expect(sendPromptMock).not.toHaveBeenCalled();

    // Once session A finishes, Save & Resend succeeds and closes the inline editor
    streamingRunRef.current = null;
    const unlockedTree = renderWithHarness(OsmatRemoteTimeline, { store: makeCrossStore(null), isMobile: false, chatPrefs }, timelineHarness);
    const unlockedSaveBtn = collectElements(unlockedTree, 'button').find(
      (b) => (b.props as { children?: unknown }).children === '保存并重发',
    )!;
    expect((unlockedSaveBtn.props as { disabled?: boolean }).disabled).toBe(false);
    (unlockedSaveBtn.props as { onClick: () => void }).onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(sendPromptMock).toHaveBeenCalledWith(
      'Draft edited while A runs',
      'sess-b',
      expect.objectContaining({ branchParentId: null, onAccepted: expect.any(Function) }),
    );
    const treeClosed = renderWithHarness(OsmatRemoteTimeline, { store: makeCrossStore(null), isMobile: false, chatPrefs }, timelineHarness);
    expect(collectElements(treeClosed, 'textarea')).toHaveLength(0);

    unmountHarness(timelineHarness);
    unmountHarness(actionsHarness);
  });

  it('keeps inline editor open when sendPrompt rejects (mock false, thrown error, or real deleted session) and closes immediately on onAccepted without waiting for stream completion', async () => {
    const entriesB = makeEntries('r_');
    const sessionB = {
      sessionId: 'sess-r',
      title: 'Session R',
      pinned: false,
      archived: false,
      modelId: 'm1',
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:01:05Z',
      entries: entriesB,
      activeLeafId: 'r_a1',
      todos: [],
    } as unknown as PersistentChatSession;
    const deletedSessionIdsRef = { current: new Set<string>() };
    const sendPromptRef = { current: vi.fn().mockResolvedValue(false) as ReturnType<typeof useProductRunActions>['sendPrompt'] };
    const actionsHarness = createHarness();
    const runActions = renderWithHarness(
      () =>
        useProductRunActions({
          connectionMode: 'server-hub',
          settings: {} as never,
          hostCapabilities: {} as never,
          models: [],
          selectedWorkspacePath: '',
          selectedAgentId: 'osmat',
          strengthProfile: 'auto',
          selectedModelId: 'm1',
          harnessMode: 'auto',
          executionPlane: 'cloud-hub',
          effortLevel: '',
          quotesByScopeRef: { current: {} },
          imagesByScopeRef: { current: {} },
          clearQuotes: vi.fn(),
          clearImageAttachments: vi.fn(),
          pendingApproval: null,
          setPendingApprovals: vi.fn(),
          setActivePageState: vi.fn(),
          setSessions: vi.fn(),
          setStreamingRun: vi.fn(),
          setLastRunAborted: vi.fn(),
          setQueuedBySession: vi.fn(),
          setCheckpoints: vi.fn(),
          setCompiledPrompt: vi.fn(),
          setActiveSessionId: vi.fn(),
          enqueuePrompt: vi.fn(),
          removeQueuedPrompt: vi.fn(),
          pushToast: vi.fn(),
          refreshAgentHub: vi.fn().mockResolvedValue(undefined),
          refreshBootstrap: vi.fn().mockResolvedValue(undefined),
          activeSessionIdRef: { current: 'sess-r' },
          sessionsRef: { current: [sessionB] },
          streamingRunRef: { current: null },
          queuedBySessionRef: { current: {} },
          runAbortRef: { current: null },
          manualAbortedRef: { current: false },
          startingRunRef: { current: false },
          runEpochRef: { current: 1 },
          activeRunSettledRef: { current: null },
          deletedSessionIdsRef,
          sendPromptRef,
        }),
      {},
      actionsHarness,
    ) as ReturnType<typeof useProductRunActions>;

    const chatPrefs = { showReasoning: false, showToolActivity: true, mergeAdjacentTools: true, showTimestamps: false, suggestedReplies: false };
    const timelineHarness = createHarness();
    const store = makeStore({
      sessionId: 'sess-r',
      entries: entriesB,
      streamingRun: null,
      editUserEntryAndRerun: runActions.editUserEntryAndRerun,
      regenerateFromEntry: runActions.regenerateFromEntry,
      retryLastTurn: runActions.retryLastTurn,
    });

    // Open inline editor and enter draft
    const initialTree = renderWithHarness(OsmatRemoteTimeline, { store, isMobile: false, chatPrefs }, timelineHarness);
    (collectElements(initialTree, MessageActionRow)[0]!.props as { onEditResend: (id: string, text: string) => void })
      .onEditResend('r_u1', 'Original prompt');
    let editTree = renderWithHarness(OsmatRemoteTimeline, { store, isMobile: false, chatPrefs }, timelineHarness);
    (collectElements(editTree, 'textarea')[0]!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'Draft that must survive rejection' },
    });
    editTree = renderWithHarness(OsmatRemoteTimeline, { store, isMobile: false, chatPrefs }, timelineHarness);

    // 1) Mock sendPrompt returns false -> edit/regenerate/retry all return false and editor stays open with draft
    const saveBtn = collectElements(editTree, 'button').find((b) => (b.props as { children?: unknown }).children === '保存并重发')!;
    (saveBtn.props as { onClick: () => void }).onClick();
    await new Promise((r) => setTimeout(r, 0));
    let stillEditingTree = renderWithHarness(OsmatRemoteTimeline, { store, isMobile: false, chatPrefs }, timelineHarness);
    expect((collectElements(stillEditingTree, 'textarea')[0]?.props as { value?: string } | undefined)?.value)
      .toBe('Draft that must survive rejection');
    expect(await runActions.regenerateFromEntry('r_a1')).toBe(false);
    expect(await runActions.retryLastTurn()).toBe(false);

    // 2) Mock sendPrompt rejects -> editUserEntryAndRerun returns false and editor stays open
    sendPromptRef.current = vi.fn().mockRejectedValue(new Error('network down'));
    expect(await runActions.editUserEntryAndRerun('r_u1', 'Draft that must survive rejection')).toBe(false);

    // 3) Real sendPrompt rejects when session is being deleted -> returns false and preserves draft
    sendPromptRef.current = runActions.sendPrompt;
    deletedSessionIdsRef.current.add('sess-r');
    const saveBtnDeleted = collectElements(stillEditingTree, 'button').find((b) => (b.props as { children?: unknown }).children === '保存并重发')!;
    (saveBtnDeleted.props as { onClick: () => void }).onClick();
    await new Promise((r) => setTimeout(r, 0));
    stillEditingTree = renderWithHarness(OsmatRemoteTimeline, { store, isMobile: false, chatPrefs }, timelineHarness);
    expect((collectElements(stillEditingTree, 'textarea')[0]?.props as { value?: string } | undefined)?.value)
      .toBe('Draft that must survive rejection');

    // 4) sendPrompt triggers onAccepted while SSE stream promise remains pending -> closes editor immediately without waiting for stream end
    let resolveStream!: (ok: boolean) => void;
    sendPromptRef.current = vi.fn((_text, _sid, opts) => {
      opts?.onAccepted?.();
      return new Promise<boolean>((resolve) => {
        resolveStream = resolve;
      });
    });
    const saveBtnAccept = collectElements(stillEditingTree, 'button').find((b) => (b.props as { children?: unknown }).children === '保存并重发')!;
    (saveBtnAccept.props as { onClick: () => void }).onClick();
    await new Promise((r) => setTimeout(r, 0));
    const closedTree = renderWithHarness(OsmatRemoteTimeline, { store, isMobile: false, chatPrefs }, timelineHarness);
    expect(collectElements(closedTree, 'textarea')).toHaveLength(0);
    resolveStream(true);

    unmountHarness(timelineHarness);
    unmountHarness(actionsHarness);
  });

  it('renders inline model picker only with >=2 models and forwards regenerateFromEntry({ modelId }) with persistModel: false', async () => {
    const models = [
      { id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', supportedEfforts: ['low', 'high'] },
      { id: 'openai/gpt-5.4', displayName: 'GPT-5.4', supportedEfforts: ['low'] },
    ];
    const openMenu = (menuModels: typeof models, onPick: (id: string) => void, isEn = false) => {
      const h = createHarness();
      const props = { isEn, align: 'start' as const, buttonClass: 'msg-action-btn', retry: vi.fn(), retryModels: menuModels, onRetryWithModel: onPick };
      const closed = renderWithHarness(MessageMoreMenu, props, h);
      (collectElements(closed, 'button')[0]!.props as { onClick: (e: { currentTarget: { getBoundingClientRect: () => DOMRect } }) => void }).onClick({
        currentTarget: { getBoundingClientRect: () => ({ top: 100, bottom: 124, left: 40, right: 64, width: 24, height: 24 } as DOMRect) },
      });
      return { h, props, opened: renderWithHarness(MessageMoreMenu, props, h) };
    };
    const origDoc = globalThis.document;
    const origWin = globalThis.window;
    const origFetch = globalThis.fetch;
    const listeners = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    (globalThis as unknown as { document: unknown }).document = { ...listeners, body: { nodeType: 1 }, documentElement: { style: {} } };
    (globalThis as unknown as { window: unknown }).window = {
      ...listeners, innerWidth: 1280, innerHeight: 800,
      location: { origin: 'http://127.0.0.1:4390', protocol: 'http:', hostname: '127.0.0.1', port: '4390', pathname: '/', search: '', href: 'http://127.0.0.1:4390/' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    };
    try {
      const single = openMenu([models[0]!], vi.fn(), true);
      expect(collectElements(single.opened, 'button').some((b) => String((b.props as { className?: string }).className ?? '').includes('msg-more-subtrigger'))).toBe(false);
      unmountHarness(single.h);

      const picked: string[] = [];
      const multi = openMenu(models, (id) => picked.push(id), false);
      const subtrigger = collectElements(multi.opened, 'button').find((b) => String((b.props as { className?: string }).className ?? '').includes('msg-more-subtrigger'))!;
      (subtrigger.props as { onClick: () => void }).onClick();
      const expanded = renderWithHarness(MessageMoreMenu, multi.props, multi.h);
      const modelBtns = collectElements(expanded, 'button').filter((b) => String((b.props as { className?: string }).className ?? '').includes('msg-more-model-item'));
      expect(modelBtns).toHaveLength(2);
      (modelBtns[1]!.props as { onClick: () => void }).onClick();
      expect(picked).toEqual(['openai/gpt-5.4']);
      unmountHarness(multi.h);

      const postedBodies: Array<Record<string, unknown>> = [];
      const pushToast = vi.fn();
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/v1/runs/stream') && typeof init?.body === 'string') {
          postedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
          return new Response('data: {"type":"run_done","turnsExecuted":1,"resolvedModel":"openai/gpt-5.4"}\n\n', {
            status: 200, headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }) as typeof fetch;

      const entries = makeEntries('m_');
      const session = {
        sessionId: 'sess-m', title: 'Model Picker', pinned: false, archived: false,
        modelId: 'anthropic/claude-opus-4-6', effort: 'high', harnessMode: 'auto', executionPlane: 'cloud-hub',
        createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:01:05Z', entries, activeLeafId: 'm_a1', todos: [],
      } as unknown as PersistentChatSession;
      const sessionsRef = { current: [session] };
      const sendPromptRef = { current: null as unknown as ReturnType<typeof useProductRunActions>['sendPrompt'] };
      const actionsHarness = createHarness();
      const actions = renderWithHarness(() => useProductRunActions({
        connectionMode: 'server-hub', settings: { upstreamBaseUrl: '' } as never, hostCapabilities: {} as never,
        models: models as never, selectedWorkspacePath: '', selectedAgentId: 'osmat', strengthProfile: 'auto',
        selectedModelId: 'anthropic/claude-opus-4-6', harnessMode: 'auto', executionPlane: 'cloud-hub', effortLevel: 'high',
        quotesByScopeRef: { current: {} }, imagesByScopeRef: { current: {} }, clearQuotes: vi.fn(), clearImageAttachments: vi.fn(),
        pendingApproval: null, pendingApprovals: [], setPendingApprovals: vi.fn(), setActivePageState: vi.fn(),
        setSessions: vi.fn(), setStreamingRun: vi.fn(), setLastRunAborted: vi.fn(), setQueuedBySession: vi.fn(),
        setCheckpoints: vi.fn(), setCompiledPrompt: vi.fn(), setActiveSessionId: vi.fn(), enqueuePrompt: vi.fn(),
        removeQueuedPrompt: vi.fn(), pushToast, refreshAgentHub: vi.fn().mockResolvedValue(undefined),
        refreshBootstrap: vi.fn().mockResolvedValue(undefined), activeSessionIdRef: { current: 'sess-m' },
        sessionsRef, streamingRunRef: { current: null }, queuedBySessionRef: { current: {} },
        runAbortRef: { current: null }, manualAbortedRef: { current: false }, startingRunRef: { current: false },
        runEpochRef: { current: 1 }, activeRunSettledRef: { current: null }, deletedSessionIdsRef: { current: new Set() },
        sendPromptRef,
      }), {}, actionsHarness) as ReturnType<typeof useProductRunActions>;
      sendPromptRef.current = actions.sendPrompt;

      const timelineHarness = createHarness();
      const store = makeStore({ sessionId: 'sess-m', entries, models: models as never, regenerateFromEntry: actions.regenerateFromEntry });
      const tree = renderWithHarness(OsmatRemoteTimeline, { store, isMobile: false, chatPrefs: { showReasoning: false, showToolActivity: true, mergeAdjacentTools: true, showTimestamps: false, suggestedReplies: false } }, timelineHarness);
      const assistantRow = collectElements(tree, MessageActionRow).find((el) => (el.props as { entryId?: string }).entryId === 'm_a1')!;
      (assistantRow.props as { onRetryWithModel: (id: string, modelId: string) => void }).onRetryWithModel('m_a1', 'openai/gpt-5.4');
      await new Promise((r) => setTimeout(r, 20));

      expect(pushToast.mock.calls).toEqual([]);
      expect(postedBodies).toHaveLength(1);
      expect(postedBodies[0]).toMatchObject({ sessionId: 'sess-m', branchParentId: null, modelId: 'openai/gpt-5.4', persistModel: false, effort: '' });
      expect(sessionsRef.current[0]!.modelId).toBe('anthropic/claude-opus-4-6');
      unmountHarness(timelineHarness);
      unmountHarness(actionsHarness);
    } finally {
      (globalThis as unknown as { document: unknown }).document = origDoc;
      (globalThis as unknown as { window: unknown }).window = origWin;
      globalThis.fetch = origFetch;
    }
  });
});
