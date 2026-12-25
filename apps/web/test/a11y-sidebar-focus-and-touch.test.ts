/**
 * Behavioral WCAG 2.2 Accessibility Regression Tests for Session Sidebar (`a11y-sidebar-focus-and-touch.test.ts`).
 * Covers:
 * 1. `LocalSessionActions`: distinct bilingual trigger `aria-label`, menu focus entry, Arrow/Home/End navigation,
 *    `Escape`/`Tab`/overlay-back focus restoration, IME guard, and outside pointer dismissal.
 * 2. `SidebarSessionRow` + `SessionRenameInput`: restoring focus to `.ah-tree-row-main` on `Enter`/`Escape`
 *    without stealing focus on external blur.
 * 3. `SidebarAgentHubPanel`: `.remote-search-clear` focus return to search `<input>`, roving `tabIndex` +
 *    `ArrowLeft`/`ArrowRight`/`Home`/`End` on `.ah-sb-archive-tabs`, and `role="status"` on `.ah-sb-loading-hint`.
 * 4. `OsmatRemoteSidebar`: mobile drawer focus handoff on open and `.mobile-menu-btn` focus restoration on close
 *    (suppressed when settings or command palette opens).
 * 5. Coarse-pointer CSS cascade rules for `.ah-tree-sub-toggle`, `.ah-tree-subrow`, and `.remote-search-clear`.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isValidElement, type Context, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  deps?: unknown[];
  cb: () => void | (() => void);
  cleanup?: () => void;
  pending: boolean;
}

interface HookHarness {
  locale: 'zh' | 'en';
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(prev[i], v));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const scheduleEffect = (cb: () => void | (() => void), deps?: unknown[]) => {
    const h = harnessBox.current;
    if (!h) return actual.useEffect(cb, deps);
    const idx = h.effectCursor++;
    const prev = h.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      h.effects[idx] = { deps, cb, cleanup: prev?.cleanup, pending: true };
    }
  };
  return {
    ...actual,
    memo: <T,>(comp: T) => comp,
    useState: <T,>(init: T | (() => T)) => {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refCursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: init };
      return h.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(fn: () => T, deps?: unknown[]) => (harnessBox.current ? fn() : actual.useMemo(fn, deps)),
    useDeferredValue: <T,>(val: T) => val,
    useSyncExternalStore: <T,>(_sub: () => () => void, snap: () => T) => snap(),
    useId: () => (harnessBox.current ? ':r-sidebar:' : actual.useId()),
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
    useContext: <T,>(ctx: Context<T>) => {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages(h.locale);
        return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import type { PersistentChatSession } from '@osmat/protocol';
import { LocalSessionActions, SessionRenameInput, type LocalSessionStoreActions } from '../src/components/LocalSessionActions';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarSessionRow } from '../src/components/SidebarSessionRow';
import { I18nContext, getMessages } from '../src/i18n/messages';
import type { Conversation } from '../src/lib/conversationList';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { consumeTopOverlayBack } from '../src/utils/overlayBackStack';

type AnyEl = ReactElement<Record<string, unknown>>;

function createHarness(locale: 'zh' | 'en' = 'en'): HookHarness {
  return { locale, states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, effectCursor: 0 };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = harnessBox.current;
  harnessBox.current = h;
  h.stateCursor = 0;
  h.refCursor = 0;
  h.effectCursor = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = prev;
  }
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (!eff.pending) continue;
    eff.pending = false;
    eff.cleanup?.();
    const res = eff.cb();
    eff.cleanup = typeof res === 'function' ? res : undefined;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
}

function collectElements(node: ReactNode, pred: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, pred, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as AnyEl;
  if (pred(el)) out.push(el);
  if (el.props && 'children' in el.props) collectElements(el.props.children as ReactNode, pred, out);
  return out;
}

function findElement(node: ReactNode, pred: (el: AnyEl) => boolean): AnyEl | null {
  return collectElements(node, pred)[0] ?? null;
}

class FakeNode {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: FakeNode[] = [];
  parent: FakeNode | null = null;
  isConnected = true;
  style: Record<string, string> = {};
  focusCalls = 0;
  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }
  append(...nodes: FakeNode[]): this {
    for (const n of nodes) {
      n.parent = this;
      this.children.push(n);
    }
    return this;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((c) => c.contains(target));
  }
  closest(selector: string): FakeNode | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (selector === '[role="tablist"]' && cur.getAttribute('role') === 'tablist') return cur;
      if (selector === '[inert]' && cur.hasAttribute('inert')) return cur;
      if (selector === '.ah-tree-row' && (cur.getAttribute('class') ?? '').includes('ah-tree-row')) return cur;
      if (selector === 'nav' && cur.tagName === 'NAV') return cur;
      cur = cur.parent;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    const visit = (n: FakeNode) => {
      for (const c of n.children) {
        if (matchesSimpleSelector(c, selector)) out.push(c);
        visit(c);
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  focus(): void {
    this.focusCalls++;
    if (typeof document !== 'undefined') {
      (document as unknown as { activeElement: unknown }).activeElement = this;
    }
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 100, right: 100, width: 100, height: 100 };
  }
}

function matchesSimpleSelector(node: FakeNode, selector: string): boolean {
  return selector.split(',').some((raw) => {
    const s = raw.trim();
    if (s === '[role="menuitem"]:not([disabled])') {
      return node.getAttribute('role') === 'menuitem' && !node.hasAttribute('disabled');
    }
    if (s === '[role="tab"]:not([disabled])') {
      return node.getAttribute('role') === 'tab' && !node.hasAttribute('disabled');
    }
    if (s === '.session-menu-popover') return (node.getAttribute('class') ?? '').includes('session-menu-popover');
    if (s === '.mobile-menu-btn') return (node.getAttribute('class') ?? '').includes('mobile-menu-btn');
    if (s === '.ah-tree-row-main') return (node.getAttribute('class') ?? '').includes('ah-tree-row-main');
    if (s.startsWith('button:not([disabled])')) return node.tagName === 'BUTTON' && !node.hasAttribute('disabled');
    if (s.startsWith('input:not([disabled])')) return node.tagName === 'INPUT' && !node.hasAttribute('disabled');
    return false;
  });
}

function installFakeDocument(root?: FakeNode) {
  const body = root ?? new FakeNode('body');
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const fakeDoc = {
    body,
    activeElement: body as unknown,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (type: string, ev: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    },
    querySelector: (selector: string) => body.querySelector(selector),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
  };
  vi.stubGlobal('document', fakeDoc);
  return fakeDoc;
}

function makeLocalSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId: 'sess-1',
    title: 'Quarterly roadmap',
    agentId: 'codex',
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
    messages: [],
    pinned: false,
    archived: false,
    ...overrides,
  } as PersistentChatSession;
}

function makeLocalActions(): LocalSessionStoreActions {
  return {
    renameSession: vi.fn(async () => {}),
    togglePinSession: vi.fn(async () => {}),
    exportSessionMarkdown: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
  };
}

function makeKeyEvent(key: string, extra: Record<string, unknown> = {}) {
  return {
    key,
    timeStamp: 1000,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    nativeEvent: { isComposing: false, keyCode: 0 },
    ...extra,
  };
}

function attachRef(el: AnyEl | null, node: FakeNode): void {
  const ref = el?.props?.ref as { current: unknown } | ((v: unknown) => void) | undefined;
  if (!ref) return;
  if (typeof ref === 'function') ref(node);
  else ref.current = node;
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('LocalSessionActions accessibility & keyboard focus', () => {
  it('exposes distinct bilingual trigger aria-label that does not equal session.title alone', () => {
    const session = makeLocalSession({ title: 'Release checklist' });
    const store = makeLocalActions();

    const enHarness = createHarness('en');
    const enTree = renderWithHarness(enHarness, () => LocalSessionActions({ session, store, onRename: vi.fn() }));
    const enBtn = findElement(enTree, (el) => el.type === 'button' && el.props['aria-haspopup'] === 'menu');
    expect(enBtn?.props['aria-label']).toBe('More actions for Release checklist');
    expect(enBtn?.props['aria-label']).not.toBe(session.title);

    const zhHarness = createHarness('zh');
    const zhTree = renderWithHarness(zhHarness, () => LocalSessionActions({ session, store, onRename: vi.fn() }));
    const zhBtn = findElement(zhTree, (el) => el.type === 'button' && el.props['aria-haspopup'] === 'menu');
    expect(zhBtn?.props['aria-label']).toBe('Release checklist 的更多操作');
    expect(zhBtn?.props['aria-label']).not.toBe(session.title);
  });

  it('moves focus to first menuitem on open, cycles with Arrow/Home/End, and restores trigger focus on Escape, Tab, and overlay back', () => {
    const doc = installFakeDocument();
    const session = makeLocalSession({ title: 'Sprint planning' });
    const store = makeLocalActions();
    const h = createHarness('en');

    const rootNode = new FakeNode('div');
    const triggerNode = new FakeNode('button', { class: 'ah-tree-copy-btn' });
    const popoverNode = new FakeNode('div', { role: 'menu', class: 'session-menu-popover' });
    const items = [0, 1, 2, 3, 4].map((i) => new FakeNode('button', { role: 'menuitem', 'data-idx': String(i) }));
    popoverNode.append(...items);
    rootNode.append(triggerNode, popoverNode);
    doc.body.append(rootNode);

    const renderAndBind = () => {
      const tree = renderWithHarness(h, () => LocalSessionActions({ session, store, onRename: vi.fn() }));
      attachRef(tree as AnyEl, rootNode);
      const triggerEl = findElement(tree, (el) => el.type === 'button' && el.props['aria-haspopup'] === 'menu');
      attachRef(triggerEl, triggerNode);
      const menuEl = findElement(tree, (el) => el.props.role === 'menu');
      if (menuEl) attachRef(menuEl, popoverNode);
      return { tree, triggerEl, menuEl };
    };

    // Initial closed render
    let rendered = renderAndBind();
    flushEffects(h);
    expect(rendered.menuEl).toBeNull();

    // Open menu -> focuses first menuitem
    (rendered.triggerEl!.props.onClick as () => void)();
    rendered = renderAndBind();
    flushEffects(h);
    expect(rendered.menuEl).not.toBeNull();
    expect(doc.activeElement).toBe(items[0]);

    const onKeyDown = rendered.menuEl!.props.onKeyDown as (ev: unknown) => void;

    // ArrowDown -> item 1, End -> item 4, ArrowDown wraps -> item 0, ArrowUp wraps -> item 4, Home -> item 0
    onKeyDown(makeKeyEvent('ArrowDown'));
    expect(doc.activeElement).toBe(items[1]);
    onKeyDown(makeKeyEvent('End'));
    expect(doc.activeElement).toBe(items[4]);
    onKeyDown(makeKeyEvent('ArrowDown'));
    expect(doc.activeElement).toBe(items[0]);
    onKeyDown(makeKeyEvent('ArrowUp'));
    expect(doc.activeElement).toBe(items[4]);
    onKeyDown(makeKeyEvent('Home'));
    expect(doc.activeElement).toBe(items[0]);

    // IME composing Escape must be ignored
    const imeEsc = makeKeyEvent('Escape', { isComposing: true, nativeEvent: { isComposing: true, keyCode: 229 } });
    onKeyDown(imeEsc);
    expect(imeEsc.preventDefault).not.toHaveBeenCalled();

    // Escape closes menu and restores focus to trigger
    const esc = makeKeyEvent('Escape');
    onKeyDown(esc);
    expect(esc.preventDefault).toHaveBeenCalled();
    expect(esc.stopPropagation).toHaveBeenCalled();
    rendered = renderAndBind();
    flushEffects(h);
    expect(rendered.menuEl).toBeNull();
    expect(doc.activeElement).toBe(triggerNode);

    // Re-open and close via Tab -> restores focus to trigger
    (rendered.triggerEl!.props.onClick as () => void)();
    rendered = renderAndBind();
    flushEffects(h);
    expect(doc.activeElement).toBe(items[0]);
    const tab = makeKeyEvent('Tab');
    (rendered.menuEl!.props.onKeyDown as (ev: unknown) => void)(tab);
    expect(tab.preventDefault).toHaveBeenCalled();
    rendered = renderAndBind();
    flushEffects(h);
    expect(rendered.menuEl).toBeNull();
    expect(doc.activeElement).toBe(triggerNode);

    // Re-open and close via registerOverlayBackHandler -> restores focus to trigger
    (rendered.triggerEl!.props.onClick as () => void)();
    rendered = renderAndBind();
    flushEffects(h);
    expect(doc.activeElement).toBe(items[0]);
    expect(consumeTopOverlayBack()).toBe(true);
    rendered = renderAndBind();
    flushEffects(h);
    expect(rendered.menuEl).toBeNull();
    expect(doc.activeElement).toBe(triggerNode);

    // Re-open and dismiss via outside pointerdown -> does NOT yank focus back to trigger
    (rendered.triggerEl!.props.onClick as () => void)();
    rendered = renderAndBind();
    flushEffects(h);
    const outsideTarget = new FakeNode('button');
    outsideTarget.focus();
    doc.dispatchEvent('pointerdown', { target: outsideTarget });
    rendered = renderAndBind();
    flushEffects(h);
    expect(rendered.menuEl).toBeNull();
    expect(doc.activeElement).toBe(outsideTarget);

    unmountHarness(h);
  });
});

describe('SidebarSessionRow & SessionRenameInput focus restoration', () => {
  function makeRowProps(isRenaming: boolean, onCloseRename: () => void, localActions: LocalSessionStoreActions) {
    const session = makeLocalSession({ title: 'Old title' });
    const item: Conversation = {
      kind: 'local',
      session,
      title: session.title,
      agent: 'codex',
      canOpen: true,
      pendingCount: 0,
      runnerLabel: 'Local',
      status: { dotClass: 'idle', badgeKind: 'none', badgeLabel: '' },
      updatedAtMs: 1000,
    } as unknown as Conversation;
    return {
      item,
      isSelected: false,
      isChecked: false,
      reconnecting: false,
      isRenaming,
      batchMode: false,
      showArchived: false,
      showDeviceTagOnRow: false,
      isEn: true,
      filterPinnedLabel: 'Pinned',
      localActions,
      onOpen: vi.fn(),
      onWarm: vi.fn(),
      onCancelWarm: vi.fn(),
      onToggleArchive: vi.fn(),
      onStartRename: vi.fn(),
      onCloseRename,
    };
  }

  it('restores focus to .ah-tree-row-main on Enter commit and Escape cancel, but not on external blur', async () => {
    const doc = installFakeDocument();
    const rowNode = new FakeNode('div', { class: 'ah-tree-row' });
    const renameInputNode = new FakeNode('input', { class: 'inline-rename-input' });
    const rowMainNode = new FakeNode('button', { class: 'ah-tree-row-main' });
    rowNode.append(renameInputNode);
    doc.body.append(rowNode);
    const localActions = makeLocalActions();

    // 1. Enter commits rename and restores focus to .ah-tree-row-main once mounted
    const rowH = createHarness('en');
    const renameH = createHarness('en');
    let renaming = true;
    const closeRename = () => {
      renaming = false;
      rowNode.children.length = 0;
      rowNode.append(rowMainNode);
    };

    const rowTree = renderWithHarness(rowH, () => SidebarSessionRow(makeRowProps(renaming, closeRename, localActions)));
    const renameEl = findElement(rowTree, (el) => el.type === SessionRenameInput);
    expect(renameEl).not.toBeNull();
    const inputEl = renderWithHarness(renameH, () =>
      SessionRenameInput(renameEl!.props as Parameters<typeof SessionRenameInput>[0]),
    ) as AnyEl;
    (inputEl.props.onKeyDown as (ev: unknown) => void)(
      makeKeyEvent('Enter', { currentTarget: { value: 'New title', closest: (s: string) => renameInputNode.closest(s) } }),
    );
    await Promise.resolve();
    expect(localActions.renameSession).toHaveBeenCalledWith('sess-1', 'New title');
    expect(renaming).toBe(false);
    expect(doc.activeElement).toBe(rowMainNode);

    // 2. Escape cancels rename without calling renameSession and restores focus to .ah-tree-row-main
    const localActions2 = makeLocalActions();
    doc.activeElement = doc.body;
    renaming = true;
    rowNode.children.length = 0;
    rowNode.append(renameInputNode);
    const renameH2 = createHarness('en');
    const rowTree2 = renderWithHarness(rowH, () => SidebarSessionRow(makeRowProps(renaming, closeRename, localActions2)));
    const renameEl2 = findElement(rowTree2, (el) => el.type === SessionRenameInput);
    const inputEl2 = renderWithHarness(renameH2, () =>
      SessionRenameInput(renameEl2!.props as Parameters<typeof SessionRenameInput>[0]),
    ) as AnyEl;
    (inputEl2.props.onKeyDown as (ev: unknown) => void)(
      makeKeyEvent('Escape', { currentTarget: { value: 'Discarded title', closest: (s: string) => renameInputNode.closest(s) } }),
    );
    await Promise.resolve();
    expect(localActions2.renameSession).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(rowMainNode);

    // 3. External blur commits rename without stealing focus from another focused control
    const externalInput = new FakeNode('textarea');
    externalInput.focus();
    renaming = true;
    rowNode.children.length = 0;
    rowNode.append(renameInputNode);
    const renameH3 = createHarness('en');
    const rowTree3 = renderWithHarness(rowH, () => SidebarSessionRow(makeRowProps(renaming, closeRename, localActions2)));
    const renameEl3 = findElement(rowTree3, (el) => el.type === SessionRenameInput);
    const inputEl3 = renderWithHarness(renameH3, () =>
      SessionRenameInput(renameEl3!.props as Parameters<typeof SessionRenameInput>[0]),
    ) as AnyEl;
    (inputEl3.props.onBlur as (ev: unknown) => void)({ currentTarget: { value: 'Blurred title' } });
    await Promise.resolve();
    expect(localActions2.renameSession).toHaveBeenCalledWith('sess-1', 'Blurred title');
    expect(doc.activeElement).toBe(externalInput);
  });
});

describe('SidebarAgentHubPanel search clear, roving tablist, and loading status', () => {
  function makePanelStores(overrides: {
    sessionFilter?: 'all' | 'pinned' | 'archived';
    searchQuery?: string;
    pinned?: boolean;
    loading?: boolean;
  } = {}) {
    const setSessionFilter = vi.fn();
    const setSessionSearchQuery = vi.fn();
    const sessions = overrides.pinned
      ? [makeLocalSession({ sessionId: 's-pin', title: 'Pinned chat', pinned: true })]
      : [];
    const store = {
      connectionMode: 'browser-local',
      sessions,
      activeSessionId: '',
      sessionFilter: overrides.sessionFilter ?? 'all',
      setSessionFilter,
      sessionSearchQuery: overrides.searchQuery ?? '',
      setSessionSearchQuery,
      sessionsUnavailable: false,
      refreshBootstrap: vi.fn(async () => {}),
      renameSession: vi.fn(async () => {}),
      togglePinSession: vi.fn(async () => {}),
      exportSessionMarkdown: vi.fn(async () => {}),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
      selectSession: vi.fn(),
      setDrawerOpen: vi.fn(),
      pushToast: vi.fn(),
      pendingApprovalsBySession: {},
    } as unknown as OsmatProductStore;
    const agentHub = {
      loading: Boolean(overrides.loading),
      runners: [],
      onlineRunners: [],
      hydratingRunnerIds: new Set<string>(),
      sessions: [],
      sessionsByRunner: {},
      allPendingApprovals: [],
      activeTarget: null,
      activeSession: null,
      activeRetry: null,
      error: null,
      streamState: 'idle',
      clearRemoteTarget: vi.fn(),
      selectRemoteSession: vi.fn(),
      warmRemoteSession: vi.fn(),
      cancelWarmRemoteSession: vi.fn(),
    } as unknown as AgentHubGlobalStore;
    return { store, agentHub, setSessionFilter, setSessionSearchQuery };
  }

  it('returns focus to the search input when .remote-search-clear is clicked', () => {
    const doc = installFakeDocument();
    const searchNode = new FakeNode('input');
    doc.body.append(searchNode);
    const { store, agentHub, setSessionSearchQuery } = makePanelStores({ searchQuery: 'deploy' });
    const h = createHarness('en');

    const tree = renderWithHarness(h, () => SidebarAgentHubPanel({ store, agentHub }));
    const searchInputEl = findElement(tree, (el) => el.type === 'input' && el.props.type === 'search');
    const clearBtnEl = findElement(tree, (el) => el.props.className === 'remote-search-clear');
    expect(searchInputEl).not.toBeNull();
    expect(clearBtnEl).not.toBeNull();

    attachRef(searchInputEl, searchNode);
    (clearBtnEl!.props.onClick as () => void)();
    expect(setSessionSearchQuery).toHaveBeenCalledWith('');
    expect(doc.activeElement).toBe(searchNode);
  });

  it('uses roving tabIndex and switches All/Pinned/Archived tabs on ArrowRight, ArrowLeft, Home, and End', () => {
    const doc = installFakeDocument();
    const { store, agentHub, setSessionFilter } = makePanelStores({ sessionFilter: 'all', pinned: true });
    const h = createHarness('en');

    const tree = renderWithHarness(h, () => SidebarAgentHubPanel({ store, agentHub }));
    const tablistEl = findElement(tree, (el) => el.props.role === 'tablist');
    const tabs = collectElements(tablistEl, (el) => el.props.role === 'tab');
    expect(tabs.length).toBe(3);
    expect(tabs.map((t) => t.props.tabIndex)).toEqual([0, -1, -1]);
    expect(tabs.map((t) => t.props['aria-selected'])).toEqual([true, false, false]);

    const tablistNode = new FakeNode('div', { role: 'tablist' });
    const tabNodes = [0, 1, 2].map(() => new FakeNode('button', { role: 'tab' }));
    tablistNode.append(...tabNodes);
    doc.body.append(tablistNode);

    const onKeyDown = tablistEl!.props.onKeyDown as (ev: unknown) => void;

    // ArrowRight from 'all' -> 'pinned'
    const rightEv = makeKeyEvent('ArrowRight', { currentTarget: tablistNode });
    onKeyDown(rightEv);
    expect(rightEv.preventDefault).toHaveBeenCalled();
    expect(setSessionFilter).toHaveBeenLastCalledWith('pinned');
    expect(doc.activeElement).toBe(tabNodes[1]);

    // End from 'all' -> 'archived'
    const endEv = makeKeyEvent('End', { currentTarget: tablistNode });
    onKeyDown(endEv);
    expect(setSessionFilter).toHaveBeenLastCalledWith('archived');
    expect(doc.activeElement).toBe(tabNodes[2]);

    // ArrowLeft from 'all' wraps -> 'archived'
    const leftEv = makeKeyEvent('ArrowLeft', { currentTarget: tablistNode });
    onKeyDown(leftEv);
    expect(setSessionFilter).toHaveBeenLastCalledWith('archived');
    expect(doc.activeElement).toBe(tabNodes[2]);

    // Home from 'archived' -> 'all'
    const archivedStores = makePanelStores({ sessionFilter: 'archived', pinned: true });
    const h2 = createHarness('en');
    const archivedTree = renderWithHarness(h2, () =>
      SidebarAgentHubPanel({ store: archivedStores.store, agentHub: archivedStores.agentHub }),
    );
    const archivedTablist = findElement(archivedTree, (el) => el.props.role === 'tablist');
    const archivedTabs = collectElements(archivedTablist, (el) => el.props.role === 'tab');
    expect(archivedTabs.map((t) => t.props.tabIndex)).toEqual([-1, -1, 0]);
    const homeEv = makeKeyEvent('Home', { currentTarget: tablistNode });
    (archivedTablist!.props.onKeyDown as (ev: unknown) => void)(homeEv);
    expect(archivedStores.setSessionFilter).toHaveBeenLastCalledWith('all');
    expect(doc.activeElement).toBe(tabNodes[0]);
  });

  it('exposes role="status" on .ah-sb-loading-hint while sessions are hydrating', () => {
    const { store, agentHub } = makePanelStores({ loading: true });
    const h = createHarness('en');
    const tree = renderWithHarness(h, () => SidebarAgentHubPanel({ store, agentHub }));
    const loadingEl = findElement(tree, (el) => el.props.className === 'ah-sb-loading-hint');
    expect(loadingEl).not.toBeNull();
    expect(loadingEl?.props.role).toBe('status');
  });
});

describe('OsmatRemoteSidebar mobile drawer focus handoff & restoration', () => {
  function makeSidebarStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
    return {
      drawerOpen: false,
      sidebarCollapsed: false,
      sidebarWidth: 280,
      connectionMode: 'browser-local',
      magpieConnected: false,
      settingsOpen: false,
      commandPaletteOpen: false,
      activeSession: null,
      pendingApprovalsBySession: {},
      setDrawerOpen: vi.fn(),
      toggleSidebarCollapsed: vi.fn(),
      setSidebarWidth: vi.fn(),
      setCommandPaletteOpen: vi.fn(),
      setSettingsOpen: vi.fn(),
      selectSession: vi.fn(),
      openWelcome: vi.fn(),
      refreshBootstrap: vi.fn(async () => {}),
      resolvePendingApproval: vi.fn(async () => {}),
      ...overrides,
    } as unknown as OsmatProductStore;
  }

  const stubAgentHub = {
    streamState: 'idle',
    onlineRunners: [],
    activeTarget: null,
    clearRemoteTarget: vi.fn(),
    refreshSnapshot: vi.fn(async () => {}),
  } as unknown as AgentHubGlobalStore;

  it('moves focus into #osmat-remote-sidebar on mobile open and restores .mobile-menu-btn on close', () => {
    const doc = installFakeDocument();
    const asideNode = new FakeNode('aside', { id: 'osmat-remote-sidebar' });
    const firstBtn = new FakeNode('button', { class: 'remote-brand' });
    asideNode.append(firstBtn);
    const mobileMenuBtn = new FakeNode('button', { class: 'remote-icon-btn mobile-menu-btn' });
    doc.body.append(asideNode, mobileMenuBtn);

    const h = createHarness('en');
    const renderSidebar = (drawerOpen: boolean, extra: Partial<OsmatProductStore> = {}) => {
      const tree = renderWithHarness(h, () =>
        OsmatRemoteSidebar({
          store: makeSidebarStore({ drawerOpen, ...extra }),
          agentHub: stubAgentHub,
          isMobile: true,
        }),
      );
      const asideEl = findElement(tree, (el) => el.props.id === 'osmat-remote-sidebar');
      attachRef(asideEl, asideNode);
      flushEffects(h);
    };

    // Start closed -> open -> focus moves inside drawer
    mobileMenuBtn.focus();
    renderSidebar(false);
    expect(doc.activeElement).toBe(mobileMenuBtn);

    renderSidebar(true);
    expect(doc.activeElement).toBe(firstBtn);

    // Close without opening another overlay -> focus returns to .mobile-menu-btn
    renderSidebar(false);
    expect(doc.activeElement).toBe(mobileMenuBtn);

    // Open again, then close while opening Settings -> does NOT steal focus back to .mobile-menu-btn
    renderSidebar(true);
    expect(doc.activeElement).toBe(firstBtn);
    const settingsFocus = new FakeNode('button');
    settingsFocus.focus();
    renderSidebar(false, { settingsOpen: true });
    expect(doc.activeElement).toBe(settingsFocus);

    // Open again, then close while opening Command Palette -> does NOT steal focus back to .mobile-menu-btn
    renderSidebar(true);
    expect(doc.activeElement).toBe(firstBtn);
    renderSidebar(false, { commandPaletteOpen: true });
    expect(doc.activeElement).toBe(firstBtn);

    unmountHarness(h);
  });
});

describe('Coarse-pointer sidebar touch targets CSS cascade', () => {
  it('enlarges .ah-tree-sub-toggle, .ah-tree-subrow, and .remote-search-clear under @media (pointer: coarse) without !important', () => {
    const v263 = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/agenthub-v263.css'), 'utf8');
    const shell = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/remote-shell.css'), 'utf8');

    const subToggleBaseIdx = v263.indexOf('.ah-tree-sub-toggle {');
    const subRowBaseIdx = v263.indexOf('.ah-tree-subrow {');
    const coarseIdx = v263.lastIndexOf('@media (pointer: coarse)');
    expect(subToggleBaseIdx).toBeGreaterThan(-1);
    expect(subRowBaseIdx).toBeGreaterThan(-1);
    expect(coarseIdx).toBeGreaterThan(subRowBaseIdx);

    const v263CoarseBlock = v263.slice(coarseIdx);
    expect(v263CoarseBlock).toContain('.ah-tree-sub-toggle { width: 34px; height: 34px; }');
    expect(v263CoarseBlock).toContain('.ah-tree-subrow { min-height: 36px; }');
    expect(v263CoarseBlock).not.toContain('!important');

    const clearBaseIdx = shell.indexOf('.remote-search-clear {');
    const shellCoarseIdx = shell.indexOf('@media (pointer: coarse)', clearBaseIdx);
    expect(clearBaseIdx).toBeGreaterThan(-1);
    expect(shellCoarseIdx).toBeGreaterThan(clearBaseIdx);
    const shellCoarseBlock = shell.slice(shellCoarseIdx, shell.indexOf('}', shellCoarseIdx + 25) + 1);
    expect(shellCoarseBlock).toContain('.remote-search-clear { width: 34px; height: 34px; }');
    expect(shellCoarseBlock).not.toContain('!important');
  });
});
