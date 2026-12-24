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
import type { OsmatProductStore } from '../src/types/product';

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
    editUserEntryAndRerun: vi.fn().mockResolvedValue(undefined),
    regenerateFromEntry: vi.fn().mockResolvedValue(undefined),
    retryLastTurn: vi.fn().mockResolvedValue(undefined),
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

  it('opens inline editor on Edit click, submits editUserEntryAndRerun on Ctrl/Cmd+Enter, cancels on Escape, and clears on thread switch', () => {
    const editUserEntryAndRerun = vi.fn().mockResolvedValue(undefined);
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
});
