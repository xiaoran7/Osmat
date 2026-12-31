/**
 * Behavioral keyboard-focus & scrollable-log regression tests for subagent preview.
 * Author: Tanner
 */
import type { Context, RefObject } from 'react';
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
const readSyncedMock = vi.hoisted(() => vi.fn());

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

vi.mock('../src/lib/searchSyncedMessages', () => ({
  currentHistory: () => undefined,
  readSyncedTranscript: (...args: unknown[]) => readSyncedMock(...args),
}));

import { ContextSubagentsPanel } from '../src/components/ContextSubagentsPanel';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { consumeTopOverlayBack } from '../src/components/Primitives';
import { I18nContext, getMessages } from '../src/i18n/messages';
import type { RemoteRunnerInfo, RemoteSessionInfo, RemoteSubagentInfo } from '../src/lib/agenthubRemoteFold';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import {
  FakeNode,
  attachRef,
  collectElements,
  findElement,
  installFakeDocument,
  type AnyEl,
} from './a11y-sidebar-test-helpers';

const activeHarnesses: HookHarness[] = [];

function createHarness(locale: 'zh' | 'en' = 'en'): HookHarness {
  const h: HookHarness = { locale, states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, effectCursor: 0 };
  activeHarnesses.push(h);
  return h;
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

function makeHub(subagents: RemoteSubagentInfo[]): AgentHubGlobalStore {
  const runner: RemoteRunnerInfo = {
    id: 'pc',
    online: true,
    hostGeneration: 'gen-1',
    universalPreview: true,
    workspaces: ['/ws'],
    workspaceLabels: {},
    remoteFsSupported: false,
    candidates: [
      {
        provider: 'codex',
        providerSessionId: 'parent-1',
        title: 'Parent task',
        workspacePath: '/ws',
        executionState: 'idle',
        lastActivityAtMs: 1_700_000_000_000,
        subagents,
      },
    ],
  };
  const parentSession: RemoteSessionInfo = {
    agent: 'codex',
    runnerId: 'pc',
    hubSessionId: 'hub-parent',
    providerSessionId: 'parent-1',
    workspacePath: '/ws',
    title: 'Parent task',
    hostGeneration: 'gen-1',
    controlConnected: false,
    online: true,
    executionState: 'idle',
    subagents,
  };
  const childSessions: RemoteSessionInfo[] = subagents.map((sub, i) => ({
    agent: 'codex',
    runnerId: 'pc',
    hubSessionId: `hub-sub-${i + 1}`,
    providerSessionId: sub.providerSessionId!,
    workspacePath: '/ws',
    title: sub.title ?? `Sub ${i + 1}`,
    hostGeneration: 'gen-1',
    controlConnected: false,
    online: true,
    executionState: sub.executionState ?? 'idle',
  }));
  return {
    runners: [runner],
    sessions: [parentSession, ...childSessions],
    activeSession: parentSession,
    activeRunner: runner,
    activeItems: [],
    fromCache: false,
    browserOnline: true,
    endpointKey: 'ep-1',
    pendingCountForSession: () => 0,
  } as unknown as AgentHubGlobalStore;
}

const SUB_A: RemoteSubagentInfo = {
  id: 'sub-a',
  providerSessionId: 'sub-prov-a',
  title: 'Researcher',
  executionState: 'completed',
  lastActivityAtMs: 1_700_000_001_000,
};

const SUB_B: RemoteSubagentInfo = {
  id: 'sub-b',
  providerSessionId: 'sub-prov-b',
  title: 'Verifier',
  executionState: 'completed',
  lastActivityAtMs: 1_700_000_002_000,
};

afterEach(() => {
  while (activeHarnesses.length > 0) {
    unmountHarness(activeHarnesses.pop()!);
  }
  harnessBox.current = null;
  readSyncedMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ContextSubagentsPanel preview focus & keyboard-scrollable log', () => {
  it('moves focus to backButtonRef on drill-in and falls back to Refresh button when backButtonRef is absent', () => {
    installFakeDocument();
    readSyncedMock.mockReturnValue(new Promise(() => {}));
    const hub = makeHub([SUB_A, SUB_B]);

    // Case 1: backButtonRef provided
    const backBtn = new FakeNode('button', { 'aria-label': 'Back' });
    const backFocus = vi.spyOn(backBtn, 'focus');
    const backButtonRef = { current: backBtn as unknown as HTMLButtonElement } as RefObject<HTMLButtonElement | null>;
    const h1 = createHarness('en');

    const listTree = renderWithHarness(h1, () =>
      ContextSubagentsPanel({ hub, isEn: true, backButtonRef }),
    );
    flushEffects(h1);
    const rows = collectElements(listTree, (el) => el.props.className === 'ah-tree-subrow');
    expect(rows).toHaveLength(2);
    const rowNodes = rows.map((row, idx) => {
      const node = new FakeNode('button', { class: 'ah-tree-subrow', 'data-idx': String(idx) });
      attachRef(row, node);
      return node;
    });
    rowNodes[0]!.focus();

    (rows[0]!.props.onClick as () => void)();
    const previewTree = renderWithHarness(h1, () =>
      ContextSubagentsPanel({ hub, isEn: true, backButtonRef }),
    );
    const refreshBtnEl = findElement(previewTree, (el) => el.props.className === 'remote-icon-btn');
    const refreshNode = new FakeNode('button', { class: 'remote-icon-btn' });
    attachRef(refreshBtnEl, refreshNode);
    flushEffects(h1);

    expect(backFocus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(backBtn);
    unmountHarness(h1);

    // Case 2: backButtonRef omitted -> falls back to Refresh button
    const h2 = createHarness('en');
    const listTree2 = renderWithHarness(h2, () => ContextSubagentsPanel({ hub, isEn: true }));
    flushEffects(h2);
    const rows2 = collectElements(listTree2, (el) => el.props.className === 'ah-tree-subrow');
    (rows2[0]!.props.onClick as () => void)();
    const previewTree2 = renderWithHarness(h2, () => ContextSubagentsPanel({ hub, isEn: true }));
    const refreshBtnEl2 = findElement(previewTree2, (el) => el.props.className === 'remote-icon-btn');
    const refreshNode2 = new FakeNode('button', { class: 'remote-icon-btn' });
    const refreshFocus2 = vi.spyOn(refreshNode2, 'focus');
    attachRef(refreshBtnEl2, refreshNode2);
    flushEffects(h2);

    expect(refreshFocus2).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(refreshNode2);
    unmountHarness(h2);
  });

  it('restores focus to originating .ah-tree-subrow on Back/Escape and falls back when the opened row disappears', () => {
    installFakeDocument();
    readSyncedMock.mockReturnValue(new Promise(() => {}));
    const backBtn = new FakeNode('button', { 'aria-label': 'Back' });
    const backButtonRef = { current: backBtn as unknown as HTMLButtonElement } as RefObject<HTMLButtonElement | null>;

    // Subcase A: originating row still exists on return
    const hub = makeHub([SUB_A, SUB_B]);
    const h = createHarness('en');
    const listTree = renderWithHarness(h, () => ContextSubagentsPanel({ hub, isEn: true, backButtonRef }));
    flushEffects(h);
    const rows = collectElements(listTree, (el) => el.props.className === 'ah-tree-subrow');
    expect(rows).toHaveLength(2);
    (rows[1]!.props.onClick as () => void)();
    renderWithHarness(h, () => ContextSubagentsPanel({ hub, isEn: true, backButtonRef }));
    flushEffects(h);

    expect(consumeTopOverlayBack()).toBe(true);
    const remountedTree = renderWithHarness(h, () => ContextSubagentsPanel({ hub, isEn: true, backButtonRef }));
    const remountedRows = collectElements(remountedTree, (el) => el.props.className === 'ah-tree-subrow');
    const remountedNodes = remountedRows.map((row, idx) => {
      const node = new FakeNode('button', { class: 'ah-tree-subrow', 'data-idx': String(idx) });
      attachRef(row, node);
      return node;
    });
    const secondFocus = vi.spyOn(remountedNodes[1]!, 'focus');
    flushEffects(h);

    expect(secondFocus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(remountedNodes[1]);
    unmountHarness(h);

    // Subcase B: opened row disappeared -> falls back to first remaining .ah-tree-subrow
    const hMissing = createHarness('en');
    const listMissing = renderWithHarness(hMissing, () => ContextSubagentsPanel({ hub, isEn: true, backButtonRef }));
    flushEffects(hMissing);
    const rowsMissing = collectElements(listMissing, (el) => el.props.className === 'ah-tree-subrow');
    (rowsMissing[1]!.props.onClick as () => void)();
    renderWithHarness(hMissing, () => ContextSubagentsPanel({ hub, isEn: true, backButtonRef }));
    flushEffects(hMissing);

    expect(consumeTopOverlayBack()).toBe(true);
    const hubOnlyA = makeHub([SUB_A]);
    const treeOnlyA = renderWithHarness(hMissing, () =>
      ContextSubagentsPanel({ hub: hubOnlyA, isEn: true, backButtonRef }),
    );
    const remainingRows = collectElements(treeOnlyA, (el) => el.props.className === 'ah-tree-subrow');
    expect(remainingRows).toHaveLength(1);
    const remainingNode = new FakeNode('button', { class: 'ah-tree-subrow' });
    const remainingFocus = vi.spyOn(remainingNode, 'focus');
    attachRef(remainingRows[0]!, remainingNode);
    flushEffects(hMissing);

    expect(remainingFocus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(remainingNode);
    unmountHarness(hMissing);

    // Subcase C: all rows disappeared -> falls back to backButtonRef.current
    const hEmpty = createHarness('en');
    const listEmpty = renderWithHarness(hEmpty, () => ContextSubagentsPanel({ hub, isEn: true, backButtonRef }));
    flushEffects(hEmpty);
    const rowsEmpty = collectElements(listEmpty, (el) => el.props.className === 'ah-tree-subrow');
    (rowsEmpty[0]!.props.onClick as () => void)();
    renderWithHarness(hEmpty, () => ContextSubagentsPanel({ hub, isEn: true, backButtonRef }));
    flushEffects(hEmpty);

    expect(consumeTopOverlayBack()).toBe(true);
    const hubEmpty = makeHub([]);
    const backFocusEmpty = vi.spyOn(backBtn, 'focus');
    backFocusEmpty.mockClear();
    renderWithHarness(hEmpty, () => ContextSubagentsPanel({ hub: hubEmpty, isEn: true, backButtonRef }));
    flushEffects(hEmpty);

    expect(backFocusEmpty).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(backBtn);
    unmountHarness(hEmpty);
  });

  it('keeps Refresh focusable via aria-disabled while loading and ignores duplicate clicks', async () => {
    installFakeDocument();
    let resolveRead: ((items: unknown[]) => void) | undefined;
    readSyncedMock.mockImplementation(() => new Promise((resolve) => {
      resolveRead = resolve;
    }));
    const hub = makeHub([SUB_A]);
    const h = createHarness('en');

    const listTree = renderWithHarness(h, () => ContextSubagentsPanel({ hub, isEn: true }));
    flushEffects(h);
    const row = findElement(listTree, (el) => el.props.className === 'ah-tree-subrow')!;
    (row.props.onClick as () => void)();

    // First preview render while initial fetch is loading
    const loadingTree = renderWithHarness(h, () => ContextSubagentsPanel({ hub, isEn: true }));
    const refreshBtn = findElement(loadingTree, (el) => el.props.className === 'remote-icon-btn')!;
    const refreshNode = new FakeNode('button', { class: 'remote-icon-btn' });
    attachRef(refreshBtn, refreshNode);
    flushEffects(h);

    expect(refreshBtn.props.disabled).toBeUndefined();
    expect(refreshBtn.props['aria-disabled']).toBe(true);
    expect(document.activeElement).toBe(refreshNode);
    expect(readSyncedMock).toHaveBeenCalledTimes(1);

    // Clicking Refresh while loading must not fire a duplicate request or lose focus
    (refreshBtn.props.onClick as () => void)();
    expect(readSyncedMock).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(refreshNode);

    // Resolve initial load -> aria-disabled clears, clicking Refresh triggers a new fetch without stealing focus
    resolveRead?.([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const idleTree = renderWithHarness(h, () => ContextSubagentsPanel({ hub, isEn: true }));
    const idleRefresh = findElement(idleTree, (el) => el.props.className === 'remote-icon-btn')!;
    expect(idleRefresh.props.disabled).toBeUndefined();
    expect(idleRefresh.props['aria-disabled']).toBeUndefined();
    (idleRefresh.props.onClick as () => void)();
    expect(readSyncedMock).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(refreshNode);
    unmountHarness(h);
  });

  it('exposes tabIndex={0} and localized aria-label on .ctx-subagent-log in en and zh', () => {
    installFakeDocument();
    readSyncedMock.mockReturnValue(new Promise(() => {}));
    const hub = makeHub([SUB_A]);

    for (const [isEn, expectedSuffix] of [[true, 'transcript'], [false, '代理日志']] as const) {
      const h = createHarness(isEn ? 'en' : 'zh');
      const listTree = renderWithHarness(h, () => ContextSubagentsPanel({ hub, isEn }));
      flushEffects(h);
      const row = findElement(listTree, (el) => el.props.className === 'ah-tree-subrow')!;
      (row.props.onClick as () => void)();

      const previewTree = renderWithHarness(h, () => ContextSubagentsPanel({ hub, isEn }));
      const log = findElement(previewTree, (el) => el.props.className === 'ctx-subagent-log');
      expect(log).not.toBeNull();
      expect(log!.props.role).toBe('log');
      expect(log!.props.tabIndex).toBe(0);
      expect(String(log!.props['aria-label'])).toContain('Researcher');
      expect(String(log!.props['aria-label'])).toContain(expectedSuffix);
      unmountHarness(h);
    }
  });

  it('forwards header Back button ref from OsmatContextSidebar to ContextSubagentsPanel', () => {
    installFakeDocument();
    const hub = makeHub([SUB_A]);
    const store = {
      rightSidebarOpen: true,
      rightSidebarTab: 'subagents',
      connectionMode: 'server-hub',
      checkpoints: [],
      setRightSidebarOpen: vi.fn(),
    } as unknown as OsmatProductStore;
    const h = createHarness('en');

    const tree = renderWithHarness(h, () =>
      OsmatContextSidebar({ store, agentHub: hub, isMobile: false }),
    );
    const backBtn = findElement(tree, (el) => el.type === 'button' && el.props['aria-label'] === 'Back');
    const panel = findElement(tree, (el) => el.type === ContextSubagentsPanel);

    expect(backBtn).not.toBeNull();
    expect(panel).not.toBeNull();
    expect(backBtn!.props.ref).toBeDefined();
    expect(panel!.props.backButtonRef).toBe(backBtn!.props.ref);
    unmountHarness(h);
  });
});
