/**
 * Behavioral WCAG 2.2 accessibility tests for `useOverlayPanelFocus`, `OsmatContextSidebar`,
 * and `ContextSubagentsPanel` (`context-sidebar-focus.test.ts`).
 * Covers:
 * - Overlay dialog semantics (`<div role="dialog" aria-modal="true" aria-labelledby="context-tool-title">`)
 *   vs docked desktop landmark (`<aside aria-labelledby="context-tool-title">`).
 * - Focus capture, entry (including tab switches), and close-time restoration across all non-drawer
 *   overlay tabs, `.mobile-menu-btn` fallback for inert left-sidebar triggers, and outside-focus preservation.
 * - Subagent preview sequential focus handoff and restoration to the matching `button.ah-tree-subrow`
 *   (or list container fallback when the row disappears).
 * Author: Tanner
 */
import { createElement, type Context, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

import { ContextSubagentsPanel } from '../src/components/ContextSubagentsPanel';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { I18nContext, I18nProvider, getMessages } from '../src/i18n/messages';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore, RightSidebarTab } from '../src/types/product';
import { consumeTopOverlayBack } from '../src/utils/overlayBackStack';
import { useOverlayPanelFocus } from '../src/utils/useAccessibleOverlay';
import { FakeNode, attachRef, collectElements, findElement, type AnyEl } from './a11y-sidebar-test-helpers';

class OverlayFakeNode extends FakeNode {
  disabled = false;
  classList = { add: () => {}, remove: () => {} };
  style: Record<string, string> = {};
  getAttributeNames(): string[] {
    return Array.from(this.attrs.keys());
  }
  override closest(selector: string): OverlayFakeNode | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (selector === '[inert]' && cur.hasAttribute('inert')) return cur as OverlayFakeNode;
      if (selector === '#osmat-remote-sidebar' && cur.getAttribute('id') === 'osmat-remote-sidebar') return cur as OverlayFakeNode;
      cur = cur.parent;
    }
    return null;
  }
  override querySelector(selector: string): OverlayFakeNode | null {
    const visit = (n: FakeNode): OverlayFakeNode | null => {
      for (const c of n.children) {
        if (selector === '.mobile-menu-btn' && (c.getAttribute('class') ?? '').includes('mobile-menu-btn')) return c as OverlayFakeNode;
        if (selector === '.session-actions > button' && c.tagName === 'BUTTON' && (c.parent?.getAttribute('class') ?? '').includes('session-actions')) {
          return c as OverlayFakeNode;
        }
        const nested = visit(c);
        if (nested) return nested;
      }
      return null;
    };
    return visit(this);
  }
}

function installOverlayDoc() {
  const body = new OverlayFakeNode('body');
  const fakeDoc = {
    body,
    documentElement: new OverlayFakeNode('html'),
    activeElement: body as unknown,
    querySelector: (selector: string) => body.querySelector(selector),
  };
  const rafMap = new Map<number, () => void>();
  let rafId = 0;
  const requestAnimationFrame = (cb: () => void) => {
    const id = ++rafId;
    rafMap.set(id, cb);
    return id;
  };
  const cancelAnimationFrame = (id: number) => {
    rafMap.delete(id);
  };
  vi.stubGlobal('HTMLElement', OverlayFakeNode);
  vi.stubGlobal('document', fakeDoc);
  vi.stubGlobal('requestAnimationFrame', requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrame);
  vi.stubGlobal('window', { requestAnimationFrame, cancelAnimationFrame });
  return {
    body,
    doc: fakeDoc,
    flushRaf: () => {
      const pending = Array.from(rafMap.entries());
      rafMap.clear();
      for (const [, cb] of pending) cb();
    },
  };
}

function createHarness(locale: 'zh' | 'en' = 'en'): HookHarness {
  return { locale, states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, effectCursor: 0 };
}

function renderWith<T>(h: HookHarness, fn: () => T): T {
  h.stateCursor = 0;
  h.refCursor = 0;
  h.effectCursor = 0;
  harnessBox.current = h;
  try { return fn(); } finally { harnessBox.current = null; }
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

function makeSidebarStore(tab: RightSidebarTab, open = true): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    rightSidebarOpen: open,
    rightSidebarTab: tab,
    rightSidebarWidth: 420,
    setRightSidebarOpen: vi.fn(),
    setRightSidebarWidth: vi.fn(),
    refreshCompiledPrompt: vi.fn(async () => {}),
    checkpoints: [],
    streamingRun: null,
    activeSession: {
      sessionId: 'sess-1',
      title: 'Focus Test Session',
      workspacePath: '/repo/osmat',
      workspaceLabel: 'osmat',
      entries: [],
      todos: [{ id: 't1', title: 'Verify focus', status: 'in_progress' }],
    },
    selectedWorkspacePath: '/repo/osmat',
    hostCapabilities: { platform: 'linux', workspaceRoot: '/repo/osmat' },
  } as unknown as OsmatProductStore;
}

function makeSubagentHub(subagents: Array<{ id: string; providerSessionId: string; title: string; executionState: string }>): AgentHubGlobalStore {
  const activeChild = {
    runnerId: 'pc-1',
    hubSessionId: 'hub-s1',
    providerSessionId: 'antigravity_s1',
    hostGeneration: 'gen-1',
    workspacePath: 'ws-repo-0123456789abcdef',
    title: 'Alpha Worker',
    agent: 'antigravity',
    executionState: 'running',
    controlConnected: false,
    online: true,
    lastActivityAtMs: 10_000,
  };
  return {
    runners: [{
      id: 'pc-1',
      deviceName: 'Workstation',
      online: true,
      localDirect: false,
      hostGeneration: 'gen-1',
      workspaces: ['ws-repo-0123456789abcdef'],
      workspaceLabels: { 'ws-repo-0123456789abcdef': 'osmat' },
      remoteFsSupported: true,
      candidates: [{
        providerSessionId: 'antigravity_p1',
        workspacePath: 'ws-repo-0123456789abcdef',
        title: 'Parent Session',
        provider: 'antigravity',
        lastActivityAtMs: 10_000,
        subagents: subagents.map((s, i) => ({ ...s, kind: 'coder', lastActivityAtMs: 10_000 - i * 1000 })),
      }],
    }],
    sessions: [activeChild],
    activeSession: activeChild,
    activeItems: [],
    browserOnline: true,
    fromCache: false,
    pendingCountForSession: () => 0,
  } as unknown as AgentHubGlobalStore;
}

afterEach(() => {
  harnessBox.current = null;
  vi.unstubAllGlobals();
  while (consumeTopOverlayBack()) { /* drain overlay back stack */ }
});

describe('useOverlayPanelFocus', () => {
  it('returns modal dialog ARIA props for overlays and omits them when docked', () => {
    const h = createHarness();
    const panelRef = { current: null as HTMLElement | null };

    const overlayResult = renderWith(h, () =>
      useOverlayPanelFocus({
        open: true,
        isOverlay: true,
        focusOnOpen: true,
        panelRef,
        tabKey: 'review',
        ariaLabelledBy: 'context-tool-title',
      }),
    );
    expect(overlayResult.panelProps).toEqual({
      tabIndex: -1,
      role: 'dialog',
      'aria-modal': true,
      'aria-labelledby': 'context-tool-title',
    });

    const dockedResult = renderWith(h, () =>
      useOverlayPanelFocus({
        open: true,
        isOverlay: false,
        focusOnOpen: false,
        panelRef,
        tabKey: 'review',
        ariaLabelledBy: 'context-tool-title',
      }),
    );
    expect(dockedResult.panelProps).toEqual({
      tabIndex: -1,
      'aria-labelledby': 'context-tool-title',
    });
    expect(dockedResult.panelProps.role).toBeUndefined();
    expect(dockedResult.panelProps['aria-modal']).toBeUndefined();
  });

  it('captures external trigger, moves focus on open & tab switch, and restores on close', () => {
    const { body, doc, flushRaf } = installOverlayDoc();
    const trigger = new OverlayFakeNode('div', { tabindex: '0' });
    const panel = new OverlayFakeNode('div', { id: 'osmat-context-sidebar' });
    body.append(trigger, panel);
    trigger.focus();

    const h = createHarness();
    const panelRef = { current: panel as unknown as HTMLElement };

    renderWith(h, () =>
      useOverlayPanelFocus({
        open: true,
        isOverlay: true,
        focusOnOpen: true,
        panelRef,
        tabKey: 'files',
        ariaLabelledBy: 'context-tool-title',
        fallbackTriggerSelector: '.session-actions > button',
      }),
    );
    flushEffects(h);
    expect(doc.activeElement).toBe(panel);
    expect(panel.focusCalls).toBe(1);

    // Switching tabs inside an already-open overlay re-focuses panel without losing original trigger
    renderWith(h, () =>
      useOverlayPanelFocus({
        open: true,
        isOverlay: true,
        focusOnOpen: true,
        panelRef,
        tabKey: 'review',
        ariaLabelledBy: 'context-tool-title',
        fallbackTriggerSelector: '.session-actions > button',
      }),
    );
    flushEffects(h);
    expect(panel.focusCalls).toBe(2);

    // Closing unmounts panel and resets activeElement to body, then rAF restores trigger
    panel.isConnected = false;
    unmountHarness(h);
    doc.activeElement = body;
    flushRaf();
    expect(doc.activeElement).toBe(trigger);
  });

  it('falls back to .mobile-menu-btn when trigger is inside an inert left mobile drawer', () => {
    const { body, doc, flushRaf } = installOverlayDoc();
    const leftSidebar = new OverlayFakeNode('nav', { id: 'osmat-remote-sidebar' });
    const rowTrigger = new OverlayFakeNode('button');
    leftSidebar.append(rowTrigger);
    const mobileMenuBtn = new OverlayFakeNode('button', { class: 'mobile-menu-btn' });
    const panel = new OverlayFakeNode('div', { id: 'osmat-context-sidebar' });
    body.append(leftSidebar, mobileMenuBtn, panel);
    rowTrigger.focus();

    const h = createHarness();
    const panelRef = { current: panel as unknown as HTMLElement };
    renderWith(h, () =>
      useOverlayPanelFocus({
        open: true,
        isOverlay: true,
        focusOnOpen: true,
        panelRef,
        tabKey: 'subagents',
        fallbackTriggerSelector: '.session-actions > button',
      }),
    );
    flushEffects(h);
    expect(doc.activeElement).toBe(panel);

    // Left drawer becomes inert while right overlay closes
    leftSidebar.attrs.set('inert', '');
    panel.isConnected = false;
    unmountHarness(h);
    doc.activeElement = body;
    flushRaf();
    expect(doc.activeElement).toBe(mobileMenuBtn);
  });

  it('does not steal focus if user moved focus outside the panel before close', () => {
    const { body, doc, flushRaf } = installOverlayDoc();
    const trigger = new OverlayFakeNode('button');
    const outside = new OverlayFakeNode('button', { class: 'is-model' });
    const panel = new OverlayFakeNode('aside', { id: 'osmat-context-sidebar' });
    body.append(trigger, outside, panel);
    trigger.focus();

    const h = createHarness();
    const panelRef = { current: panel as unknown as HTMLElement };
    renderWith(h, () =>
      useOverlayPanelFocus({
        open: true,
        isOverlay: false,
        focusOnOpen: true,
        panelRef,
        tabKey: 'sidechat',
      }),
    );
    flushEffects(h);
    expect(doc.activeElement).toBe(panel);

    outside.focus();
    panel.isConnected = false;
    unmountHarness(h);
    flushRaf();
    expect(doc.activeElement).toBe(outside);
  });
});

describe('OsmatContextSidebar dialog semantics & non-drawer focus', () => {
  it('renders <div role="dialog" aria-modal="true"> for undocked overlays and <aside> when docked', () => {
    const tabs: RightSidebarTab[] = ['review', 'files', 'prompts', 'devices', 'steps', 'snippets', 'collab', 'team', 'board', 'sidechat', 'subagents'];
    for (const tab of tabs) {
      const mobileHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(OsmatContextSidebar, { store: makeSidebarStore(tab), isMobile: true, isOverlay: true }),
        ),
      );
      expect(mobileHtml).toMatch(/<div [^>]*id="osmat-context-sidebar"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="context-tool-title"/);
      expect(mobileHtml).not.toMatch(/<aside [^>]*id="osmat-context-sidebar"/);
    }

    const compactHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatContextSidebar, { store: makeSidebarStore('review'), isMobile: false, isOverlay: true }),
      ),
    );
    expect(compactHtml).toMatch(/<div [^>]*id="osmat-context-sidebar"[^>]*role="dialog"[^>]*aria-labelledby="context-tool-title"/);
    expect(compactHtml).not.toContain('aria-modal');

    const dockedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatContextSidebar, { store: makeSidebarStore('review'), isMobile: false, isOverlay: false }),
      ),
    );
    expect(dockedHtml).toMatch(/<aside [^>]*id="osmat-context-sidebar"[^>]*aria-labelledby="context-tool-title"/);
    expect(dockedHtml).not.toContain('role="dialog"');
    expect(dockedHtml).not.toContain('aria-modal="true"');
  });

  it('moves focus into #osmat-context-sidebar and restores trigger for non-drawer review tab in overlay mode', () => {
    const { body, doc, flushRaf } = installOverlayDoc();
    const actionsWrap = new OverlayFakeNode('div', { class: 'session-actions' });
    const actionsBtn = new OverlayFakeNode('button');
    actionsWrap.append(actionsBtn);
    const panel = new OverlayFakeNode('div', { id: 'osmat-context-sidebar' });
    body.append(actionsWrap, panel);
    actionsBtn.focus();

    const h = createHarness('en');
    const tree = renderWith(h, () =>
      OsmatContextSidebar({ store: makeSidebarStore('review'), isMobile: true, isOverlay: true }),
    ) as ReactNode;
    const dialogEl = findElement(tree, (el: AnyEl) => el.props.id === 'osmat-context-sidebar');
    expect(dialogEl?.type).toBe('div');
    expect(dialogEl?.props.role).toBe('dialog');
    expect(dialogEl?.props['aria-modal']).toBe(true);
    attachRef(dialogEl, panel);
    flushEffects(h);
    expect(doc.activeElement).toBe(panel);

    panel.isConnected = false;
    unmountHarness(h);
    doc.activeElement = body;
    flushRaf();
    expect(doc.activeElement).toBe(actionsBtn);
  });

  it('re-focuses newly mounted panel and preserves trigger when crossing docked <-> overlay while focus was in panel or lost', () => {
    const tabs: RightSidebarTab[] = ['sidechat', 'subagents'];
    const directions: Array<{ fromOverlay: boolean; toOverlay: boolean }> = [
      { fromOverlay: false, toOverlay: true },
      { fromOverlay: true, toOverlay: false },
    ];
    const focusModes = ['panel', 'child-button', 'child-input', 'body'] as const;

    for (const tab of tabs) {
      for (const { fromOverlay, toOverlay } of directions) {
        for (const focusMode of focusModes) {
          const { body, doc, flushRaf } = installOverlayDoc();
          const trigger = new OverlayFakeNode('button', { class: 'header-action-pill' });
          const oldPanel = new OverlayFakeNode(fromOverlay ? 'div' : 'aside', { id: 'osmat-context-sidebar' });
          const oldChildBtn = new OverlayFakeNode('button', { class: 'remote-icon-btn' });
          const oldChildInput = new OverlayFakeNode('textarea', { class: 'sidechat-input' });
          oldPanel.append(oldChildBtn, oldChildInput);
          const newPanel = new OverlayFakeNode(toOverlay ? 'div' : 'aside', { id: 'osmat-context-sidebar' });
          const newChildBtn = new OverlayFakeNode('button', { class: 'remote-icon-btn' });
          newPanel.append(newChildBtn);
          body.append(trigger, oldPanel);
          trigger.focus();

          const h = createHarness('en');
          const openTree = renderWith(h, () =>
            OsmatContextSidebar({ store: makeSidebarStore(tab, true), isMobile: false, isOverlay: fromOverlay }),
          ) as ReactNode;
          const oldEl = findElement(openTree, (el: AnyEl) => el.props.id === 'osmat-context-sidebar');
          expect(oldEl?.type).toBe(fromOverlay ? 'div' : 'aside');
          attachRef(oldEl, oldPanel);
          flushEffects(h);
          expect(doc.activeElement).toBe(oldPanel);

          if (focusMode === 'child-button') oldChildBtn.focus();
          else if (focusMode === 'child-input') oldChildInput.focus();
          else if (focusMode === 'body') doc.activeElement = body;

          // Simulate React replacing <aside> <-> <div> across responsive breakpoint while sidebar stays open
          oldPanel.isConnected = false;
          if (oldPanel.contains(doc.activeElement as FakeNode | null)) doc.activeElement = body;
          body.append(newPanel);

          const resizedTree = renderWith(h, () =>
            OsmatContextSidebar({ store: makeSidebarStore(tab, true), isMobile: false, isOverlay: toOverlay }),
          ) as ReactNode;
          const newEl = findElement(resizedTree, (el: AnyEl) => el.props.id === 'osmat-context-sidebar');
          expect(newEl?.type).toBe(toOverlay ? 'div' : 'aside');
          if (toOverlay) {
            expect(newEl?.props.role).toBe('dialog');
            expect(newEl?.props['aria-modal']).toBeUndefined();
          } else {
            expect(newEl?.props.role).toBeUndefined();
            expect(newEl?.props['aria-modal']).toBeUndefined();
          }
          attachRef(newEl, newPanel);
          flushEffects(h);
          expect(doc.activeElement).toBe(newPanel);

          // Move focus to a descendant inside the new panel (e.g. Back button) before closing
          newChildBtn.focus();
          expect(doc.activeElement).toBe(newChildBtn);

          // Close the sidebar after the breakpoint transition
          renderWith(h, () =>
            OsmatContextSidebar({ store: makeSidebarStore(tab, false), isMobile: false, isOverlay: toOverlay }),
          );
          newPanel.isConnected = false;
          flushEffects(h);
          doc.activeElement = body;
          flushRaf();
          expect(doc.activeElement).toBe(trigger);
        }
      }
    }
  });

  it('preserves valid external focus across non-modal docked <-> compact overlay resize without stealing it', () => {
    const tabs: RightSidebarTab[] = ['sidechat', 'subagents'];
    const directions: Array<{ fromOverlay: boolean; toOverlay: boolean }> = [
      { fromOverlay: false, toOverlay: true },
      { fromOverlay: true, toOverlay: false },
    ];
    const externalKinds = ['composer', 'model-btn', 'header-btn'] as const;

    for (const tab of tabs) {
      for (const { fromOverlay, toOverlay } of directions) {
        for (const kind of externalKinds) {
          const { body, doc, flushRaf } = installOverlayDoc();
          const trigger = new OverlayFakeNode('button', { class: 'header-action-pill' });
          const external =
            kind === 'composer'
              ? new OverlayFakeNode('textarea', { class: 'composer-input' })
              : kind === 'model-btn'
                ? new OverlayFakeNode('button', { class: 'is-model' })
                : new OverlayFakeNode('button', { class: 'header-action-pill' });
          const oldPanel = new OverlayFakeNode(fromOverlay ? 'div' : 'aside', { id: 'osmat-context-sidebar' });
          const newPanel = new OverlayFakeNode(toOverlay ? 'div' : 'aside', { id: 'osmat-context-sidebar' });
          body.append(trigger, external, oldPanel);
          trigger.focus();

          const h = createHarness('en');
          const openTree = renderWith(h, () =>
            OsmatContextSidebar({ store: makeSidebarStore(tab, true), isMobile: false, isOverlay: fromOverlay }),
          ) as ReactNode;
          attachRef(findElement(openTree, (el: AnyEl) => el.props.id === 'osmat-context-sidebar'), oldPanel);
          flushEffects(h);
          expect(doc.activeElement).toBe(oldPanel);

          // User moves focus outside the non-modal drawer (e.g. typing in main composer)
          external.focus();
          expect(doc.activeElement).toBe(external);

          // Cross non-modal docked <-> compact overlay breakpoint
          oldPanel.isConnected = false;
          body.append(newPanel);
          const resizedTree = renderWith(h, () =>
            OsmatContextSidebar({ store: makeSidebarStore(tab, true), isMobile: false, isOverlay: toOverlay }),
          ) as ReactNode;
          attachRef(findElement(resizedTree, (el: AnyEl) => el.props.id === 'osmat-context-sidebar'), newPanel);
          flushEffects(h);
          expect(doc.activeElement).toBe(external);
          expect(newPanel.focusCalls).toBe(0);

          // Closing while focus remains outside must also preserve external focus
          renderWith(h, () =>
            OsmatContextSidebar({ store: makeSidebarStore(tab, false), isMobile: false, isOverlay: toOverlay }),
          );
          newPanel.isConnected = false;
          flushEffects(h);
          flushRaf();
          expect(doc.activeElement).toBe(external);
        }
      }
    }
  });

  it('moves external focus into dialog when transitioning into true mobile modal', () => {
    for (const startOverlay of [false, true]) {
      const { body, doc } = installOverlayDoc();
      const trigger = new OverlayFakeNode('button', { class: 'header-action-pill' });
      const composer = new OverlayFakeNode('textarea', { class: 'composer-input' });
      const startPanel = new OverlayFakeNode(startOverlay ? 'div' : 'aside', { id: 'osmat-context-sidebar' });
      const modalPanel = startOverlay ? startPanel : new OverlayFakeNode('div', { id: 'osmat-context-sidebar' });
      body.append(trigger, composer, startPanel);
      trigger.focus();

      const h = createHarness('en');
      const openTree = renderWith(h, () =>
        OsmatContextSidebar({ store: makeSidebarStore('sidechat', true), isMobile: false, isOverlay: startOverlay }),
      ) as ReactNode;
      attachRef(findElement(openTree, (el: AnyEl) => el.props.id === 'osmat-context-sidebar'), startPanel);
      flushEffects(h);

      composer.focus();
      expect(doc.activeElement).toBe(composer);

      if (!startOverlay) {
        startPanel.isConnected = false;
        body.append(modalPanel);
      }
      const mobileTree = renderWith(h, () =>
        OsmatContextSidebar({ store: makeSidebarStore('sidechat', true), isMobile: true, isOverlay: true }),
      ) as ReactNode;
      const mobileEl = findElement(mobileTree, (el: AnyEl) => el.props.id === 'osmat-context-sidebar');
      expect(mobileEl?.props['aria-modal']).toBe(true);
      attachRef(mobileEl, modalPanel);
      flushEffects(h);
      expect(doc.activeElement).toBe(modalPanel);
    }
  });
});

describe('ContextSubagentsPanel sequential focus handoff', () => {
  it('moves focus to preview container on select and restores matching subagent button on Escape/Back', () => {
    const { body, doc } = installOverlayDoc();
    const hub = makeSubagentHub([
      { id: 'w1', providerSessionId: 'antigravity_s1', title: 'Alpha Worker', executionState: 'running' },
      { id: 'w2', providerSessionId: 'antigravity_s2', title: 'Beta Worker', executionState: 'idle' },
    ]);

    const h = createHarness('en');
    const listSection = new OverlayFakeNode('section', { class: 'ctx-subagents' });
    const btnAlpha = new OverlayFakeNode('button', { class: 'ah-tree-subrow' });
    const btnBeta = new OverlayFakeNode('button', { class: 'ah-tree-subrow' });
    listSection.append(btnAlpha, btnBeta);
    body.append(listSection);

    const mountList = (currentHub: AgentHubGlobalStore) => {
      const tree = renderWith(h, () => ContextSubagentsPanel({ hub: currentHub, isEn: true })) as ReactElement;
      const section = findElement(tree, (el: AnyEl) => el.type === 'section');
      const rows = collectElements(tree, (el: AnyEl) => el.type === 'button' && el.props.className === 'ah-tree-subrow');
      attachRef(section, listSection);
      if (rows[0]) attachRef(rows[0], btnAlpha);
      if (rows[1]) attachRef(rows[1], btnBeta);
      return { section, rows };
    };

    const initial = mountList(hub);
    flushEffects(h);
    expect(initial.section?.props.tabIndex).toBe(-1);
    expect(initial.rows).toHaveLength(2);

    // Activate second subagent row
    btnBeta.focus();
    (initial.rows[1]!.props.onClick as () => void)();

    // Render preview view
    const previewSection = new OverlayFakeNode('section', { class: 'ctx-subagents' });
    body.append(previewSection);
    const previewTree = renderWith(h, () => ContextSubagentsPanel({ hub, isEn: true })) as ReactElement;
    const previewEl = findElement(previewTree, (el: AnyEl) => el.type === 'section');
    expect(previewEl?.props.tabIndex).toBe(-1);
    attachRef(previewEl, previewSection);
    flushEffects(h);
    expect(doc.activeElement).toBe(previewSection);

    // Trigger Escape / Back handler via overlay back stack (does not close sidebar)
    expect(consumeTopOverlayBack()).toBe(true);

    // Re-render list view: focus should return to btnBeta
    mountList(hub);
    flushEffects(h);
    expect(doc.activeElement).toBe(btnBeta);

    // Now test fallback to list container when the selected subagent disappears
    (initial.rows[1]!.props.onClick as () => void)();
    const previewTree2 = renderWith(h, () => ContextSubagentsPanel({ hub, isEn: true })) as ReactElement;
    attachRef(findElement(previewTree2, (el: AnyEl) => el.type === 'section'), previewSection);
    flushEffects(h);
    expect(doc.activeElement).toBe(previewSection);

    const reducedHub = makeSubagentHub([
      { id: 'w1', providerSessionId: 'antigravity_s1', title: 'Alpha Worker', executionState: 'running' },
    ]);
    expect(consumeTopOverlayBack()).toBe(true);
    mountList(reducedHub);
    flushEffects(h);
    expect(doc.activeElement).toBe(listSection);
  });
});
